import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { MacError, type MacClient } from "./client.js";

/**
 * Screen and UI system calls: targeted screenshots, displays, the accessibility tree, clipboard
 * data types, and the mouse actions that need more than `click`. Everything user-supplied reaches
 * a script as argv, never inside its source.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const SCREEN_RECORDING_HINT =
  "The host process likely needs Screen Recording permission (System Settings → Privacy & Security → Screen Recording).";

/** A temp file path in `os.tmpdir()`; the file is removed when `fn` settles, whether it threw or not. */
async function withTempFile<T>(ext: string, fn: (file: string) => Promise<T>): Promise<T> {
  const file = path.join(os.tmpdir(), `mcp-macos-${randomUUID()}.${ext}`);
  try {
    return await fn(file);
  } finally {
    await fs.rm(file, { force: true });
  }
}

/** Width in pixels from a PNG header (IHDR), or `undefined` when `buf` is not a PNG. */
export function pngWidth(buf: Buffer): number | undefined {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(signature) || buf.toString("ascii", 12, 16) !== "IHDR") {
    return undefined;
  }
  return buf.readUInt32BE(16);
}

/** `screencapture` flags for one rectangle or one display; none means every display, like `screenshot`. */
export function captureArgs(target: { rect?: Rect; display?: number }): string[] {
  if (target.rect && target.display !== undefined) {
    throw new MacError("Pass either a rectangle (x, y, width, height) or a display, not both.");
  }
  if (target.rect) {
    const { x, y, width, height } = target.rect;
    return ["-R", `${x},${y},${width},${height}`];
  }
  if (target.display !== undefined) return ["-D", String(target.display)];
  return [];
}

/**
 * Capture the screen (or part of it) as a PNG and return it base64-encoded. With `maxWidth`, an image
 * wider than that is downsized with `sips` (ships with macOS) so it costs fewer tokens; a smaller
 * image is never enlarged.
 */
export async function capturePng(
  client: MacClient,
  target: { rect?: Rect; display?: number },
  maxWidth?: number,
): Promise<string> {
  const flags = captureArgs(target);
  return withTempFile("png", async (file) => {
    const r = await client.run("screencapture", ["-x", "-t", "png", ...flags, file], { timeoutMs: 20_000 });
    if (r.code !== 0) {
      throw new MacError(`screencapture failed (${r.stderr.trim() || `exit ${r.code}`}). ${SCREEN_RECORDING_HINT}`);
    }
    let data: Buffer;
    try {
      data = await fs.readFile(file);
    } catch {
      throw new MacError(`screencapture produced no image. ${SCREEN_RECORDING_HINT}`);
    }
    const width = pngWidth(data);
    if (maxWidth !== undefined && width !== undefined && width > maxWidth) {
      const s = await client.run("sips", ["--resampleWidth", String(maxWidth), file], { timeoutMs: 20_000 });
      if (s.code !== 0) throw new MacError(`sips failed (${s.stderr.trim() || `exit ${s.code}`}).`);
      data = await fs.readFile(file);
    }
    return data.toString("base64");
  });
}

// ---- windows ----

/** Parse the JSON a bounds script printed; `null` means the app has no window. */
export function parseBounds(text: string): Rect | null {
  const v = parseScriptJson(text);
  if (v.error === "no-window") return null;
  const { x, y, width, height } = v as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new MacError("Could not read the window bounds.");
  }
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

/** Script text is JSON produced by our own JXA; anything else is a failure to report, not to crash on. */
function parseScriptJson(text: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new MacError(`Unexpected script output: ${text.slice(0, 200)}`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new MacError("Unexpected script output.");
  return v as Record<string, unknown>;
}

/**
 * Shared JXA helpers. `argv[0]` is an app (process) name, empty for the frontmost app. Everything that
 * reads a UI property goes through `read`, because many accessibility properties throw.
 */
const UI_PRELUDE = `
var se = Application("System Events");
function read(f) { try { var v = f(); return v === undefined || v === null ? null : v; } catch (e) { return null; } }
function text(v, max) { return v === null ? null : String(v).slice(0, max); }
function frontWindow(appName) {
  var proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
  var wins = proc.windows();
  return { name: proc.name(), window: wins.length ? wins[0] : null };
}
function describe(el, depth) {
  var pos = read(function () { return el.position(); });
  var size = read(function () { return el.size(); });
  var value = read(function () { return el.value(); });
  return {
    depth: depth,
    role: text(read(function () { return el.role(); }), 60),
    subrole: text(read(function () { return el.subrole(); }), 60),
    title: text(read(function () { return el.title(); }) || read(function () { return el.name(); }), 200),
    description: text(read(function () { return el.description(); }), 200),
    value: typeof value === "object" ? null : text(value, 200),
    enabled: read(function () { return el.enabled(); }),
    x: pos ? Math.round(pos[0]) : null,
    y: pos ? Math.round(pos[1]) : null,
    width: size ? Math.round(size[0]) : null,
    height: size ? Math.round(size[1]) : null
  };
}
function children(el) { return read(function () { return el.uiElements(); }) || []; }
`;

const WINDOW_BOUNDS_SCRIPT = `${UI_PRELUDE}
function run(argv) {
  var fw = frontWindow(argv[0]);
  if (!fw.window) return JSON.stringify({ error: "no-window" });
  var pos = fw.window.position();
  var size = fw.window.size();
  return JSON.stringify({ x: Math.round(pos[0]), y: Math.round(pos[1]), width: Math.round(size[0]), height: Math.round(size[1]) });
}`;

/** Screen rectangle of the front window of `app` (the frontmost app when omitted). Needs Accessibility. */
export async function frontWindowBounds(client: MacClient, app?: string): Promise<Rect> {
  const out = await client.jxaArgv(WINDOW_BOUNDS_SCRIPT, [app ?? ""], 15_000);
  const bounds = parseBounds(out);
  if (!bounds) throw new MacError(`${app ? `'${app}'` : "The frontmost app"} has no open window.`);
  if (bounds.width <= 0 || bounds.height <= 0) throw new MacError("The window has no visible area.");
  return bounds;
}

// ---- displays ----

export interface DisplayInfo {
  /** 1-based, main display first: the value to pass to `screenshot_region`'s `display`. */
  display: number;
  name: string;
  main: boolean;
  /** Size in screen points, the unit the click and screenshot coordinates use. */
  width: number | null;
  height: number | null;
  /** Physical pixels, when reported. */
  pixelWidth: number | null;
  pixelHeight: number | null;
  /** Pixels per point (2 on a Retina display). */
  scale: number | null;
  retina: boolean;
}

function dimensions(s: unknown): [number, number] | null {
  const m = typeof s === "string" ? s.match(/(\d+)\s*x\s*(\d+)/i) : null;
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Parse `system_profiler SPDisplaysDataType -json` into one entry per attached display. */
export function parseDisplays(json: string): DisplayInfo[] {
  let root: unknown;
  try {
    root = JSON.parse(json);
  } catch {
    throw new MacError("Could not parse system_profiler output.");
  }
  const gpus = ((root as { SPDisplaysDataType?: unknown })?.SPDisplaysDataType ?? []) as Array<Record<string, unknown>>;
  const found: Array<Omit<DisplayInfo, "display">> = [];
  for (const gpu of gpus) {
    const screens = Array.isArray(gpu.spdisplays_ndrvs) ? (gpu.spdisplays_ndrvs as Array<Record<string, unknown>>) : [];
    for (const d of screens) {
      const points = dimensions(d._spdisplays_resolution);
      const pixels = dimensions(d._spdisplays_pixels);
      const scale = points && pixels ? Math.round((pixels[0] / points[0]) * 10) / 10 : null;
      found.push({
        name: typeof d._name === "string" ? d._name : "Display",
        main: d.spdisplays_main === "spdisplays_yes",
        width: points?.[0] ?? null,
        height: points?.[1] ?? null,
        pixelWidth: pixels?.[0] ?? null,
        pixelHeight: pixels?.[1] ?? null,
        scale,
        retina: d.spdisplays_retina === "spdisplays_yes" || (scale !== null && scale > 1),
      });
    }
  }
  found.sort((a, b) => Number(b.main) - Number(a.main));
  return found.map((d, i) => ({ display: i + 1, ...d }));
}

export async function listDisplays(client: MacClient): Promise<DisplayInfo[]> {
  const r = await client.run("system_profiler", ["SPDisplaysDataType", "-json"], { timeoutMs: 20_000 });
  if (r.timedOut) throw new MacError("system_profiler timed out.");
  if (r.code !== 0) throw new MacError(`system_profiler failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return parseDisplays(r.stdout);
}

// ---- accessibility tree ----

export interface UiElement {
  depth: number;
  role: string | null;
  subrole: string | null;
  title: string | null;
  description: string | null;
  value: string | null;
  enabled: boolean | null;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
}

export interface UiTree {
  app: string;
  truncated: boolean;
  elements: UiElement[];
}

const INSPECT_SCRIPT = `${UI_PRELUDE}
function run(argv) {
  var maxDepth = parseInt(argv[1], 10);
  var limit = parseInt(argv[2], 10);
  var fw = frontWindow(argv[0]);
  if (!fw.window) return JSON.stringify({ error: "no-window", app: fw.name });
  var elements = [];
  var truncated = false;
  function walk(el, depth) {
    if (elements.length >= limit) { truncated = true; return; }
    elements.push(describe(el, depth));
    if (depth >= maxDepth) return;
    var kids = children(el);
    for (var i = 0; i < kids.length; i++) {
      if (elements.length >= limit) { truncated = true; return; }
      walk(kids[i], depth + 1);
    }
  }
  walk(fw.window, 0);
  return JSON.stringify({ app: fw.name, truncated: truncated, elements: elements });
}`;

/** Parse the JSON printed by the inspect script. */
export function parseUiTree(text: string): UiTree {
  const v = parseScriptJson(text);
  if (v.error === "no-window") throw new MacError(`${String(v.app ?? "The app")} has no open window.`);
  if (!Array.isArray(v.elements)) throw new MacError("Unexpected accessibility tree output.");
  return { app: String(v.app ?? ""), truncated: v.truncated === true, elements: v.elements as UiElement[] };
}

/**
 * The accessibility tree of the front window of `app` (frontmost app when omitted), breadth limited by
 * `limit` and depth by `maxDepth`. Needs Accessibility permission.
 */
export async function inspectUi(
  client: MacClient,
  opts: { app?: string; maxDepth: number; limit: number },
): Promise<UiTree> {
  const out = await client.jxaArgv(INSPECT_SCRIPT, [opts.app ?? "", String(opts.maxDepth), String(opts.limit)], 45_000);
  return parseUiTree(out);
}

export interface UiCandidate {
  index: number;
  role: string | null;
  title: string | null;
  description: string | null;
  x: number | null;
  y: number | null;
}

const PRESS_SCRIPT = `${UI_PRELUDE}
function run(argv) {
  var role = argv[1];
  var label = argv[2];
  var index = argv[3] === "" ? -1 : parseInt(argv[3], 10);
  var fw = frontWindow(argv[0]);
  if (!fw.window) return JSON.stringify({ status: "no-window", app: fw.name });
  var matches = [];
  var elements = [];
  var others = [];
  var visited = 0;
  function walk(el, depth) {
    if (visited++ >= 2000) return;
    var d = describe(el, depth);
    var roleOk = role === "" || d.role === role;
    var named = d.title !== null && d.title !== "" || d.description !== null && d.description !== "";
    if (roleOk && (d.title === label || d.description === label)) {
      matches.push({ index: matches.length, role: d.role, title: d.title, description: d.description, x: d.x, y: d.y });
      elements.push(el);
    } else if (roleOk && named && others.length < 20) {
      others.push({ index: -1, role: d.role, title: d.title, description: d.description, x: d.x, y: d.y });
    }
    if (depth >= 8) return;
    var kids = children(el);
    for (var i = 0; i < kids.length; i++) walk(kids[i], depth + 1);
  }
  walk(fw.window, 0);
  if (matches.length === 0) return JSON.stringify({ status: "none", candidates: others });
  if (matches.length > 1 && index < 0) return JSON.stringify({ status: "ambiguous", candidates: matches });
  var pick = matches.length === 1 && index < 0 ? 0 : index;
  if (pick >= matches.length) return JSON.stringify({ status: "ambiguous", candidates: matches });
  var el = elements[pick];
  try { el.actions.byName("AXPress").perform(); } catch (e) { el.click(); }
  return JSON.stringify({ status: "pressed", element: matches[pick] });
}`;

/**
 * Press a UI element of the front window of `app` found by exact title/description (and role, when
 * given) through System Events. Throws, listing the candidates, when nothing or several elements match
 * and `index` (0-based among the matches) does not pick one. Needs Accessibility permission.
 */
export async function pressElement(
  client: MacClient,
  opts: { app?: string; role?: string; label: string; index?: number },
): Promise<UiCandidate> {
  const out = await client.jxaArgv(
    PRESS_SCRIPT,
    [opts.app ?? "", opts.role ?? "", opts.label, opts.index === undefined ? "" : String(opts.index)],
    45_000,
  );
  const v = parseScriptJson(out);
  const list = (Array.isArray(v.candidates) ? (v.candidates as UiCandidate[]) : [])
    .map((c) => `${c.index >= 0 ? `[${c.index}] ` : ""}${c.role ?? "?"} "${c.title || c.description || ""}" at ${c.x},${c.y}`)
    .join("; ");
  switch (v.status) {
    case "pressed":
      return v.element as UiCandidate;
    case "no-window":
      throw new MacError(`${String(v.app ?? "The app")} has no open window.`);
    case "none":
      throw new MacError(
        `No element matches "${opts.label}"${opts.role ? ` with role ${opts.role}` : ""}.` +
          (list ? ` Elements with a title: ${list}` : ""),
      );
    case "ambiguous":
      throw new MacError(`Several elements match "${opts.label}"; pass \`index\` to pick one. Matches: ${list}`);
    default:
      throw new MacError("Unexpected script output.");
  }
}

// ---- clipboard ----

export interface ClipboardType {
  type: string;
  kind: string;
  bytes: number;
}

const CLIPBOARD_KINDS: Record<string, string> = {
  utf8: "text",
  ut16: "text",
  TEXT: "text",
  string: "text",
  "Unicode text": "text",
  PNGf: "image/png",
  TIFF: "image/tiff",
  JPEG: "image/jpeg",
  PDF: "pdf",
  furl: "file",
  "file URL": "file",
  RTF: "rich text",
  HTML: "html",
};

/** Parse `type<TAB>size` lines from the clipboard-info script into labelled types. */
export function parseClipboardInfo(text: string): ClipboardType[] {
  const out: ClipboardType[] = [];
  for (const line of text.split("\n")) {
    const [rawType, rawSize] = line.split("\t");
    if (!rawType?.trim()) continue;
    const type = rawType.trim().replace(/^«class (.+)»$/, "$1");
    out.push({ type, kind: CLIPBOARD_KINDS[type] ?? "other", bytes: Number(rawSize) || 0 });
  }
  return out;
}

export async function clipboardInfo(client: MacClient): Promise<ClipboardType[]> {
  const out = await client.osaArgv(
    [
      'set out to ""',
      "repeat with i in (clipboard info)",
      "set out to out & (item 1 of i as text) & tab & (item 2 of i as text) & linefeed",
      "end repeat",
      "return out",
    ],
    [],
  );
  return parseClipboardInfo(out);
}

/** Largest clipboard image returned, so one call cannot flood the model's context. */
const MAX_CLIPBOARD_IMAGE_BYTES = 20 * 1024 * 1024;

/** The clipboard image as base64 PNG. Throws when the clipboard holds no image. */
export async function getClipboardImage(client: MacClient): Promise<string> {
  return withTempFile("png", async (file) => {
    try {
      await client.osaArgv(
        [
          "on run argv",
          "set pngData to (the clipboard as «class PNGf»)",
          "set f to open for access (POSIX file (item 1 of argv)) with write permission",
          "try",
          "set eof of f to 0",
          "write pngData to f",
          "on error errMsg number errNum",
          "close access f",
          "error errMsg number errNum",
          "end try",
          "close access f",
          "end run",
        ],
        [file],
      );
    } catch (e) {
      if (e instanceof MacError && /PNGf|-1700/.test(e.message)) {
        throw new MacError("The clipboard holds no image. Use clipboard_info to see what it holds.");
      }
      throw e;
    }
    const data = await fs.readFile(file);
    if (data.length === 0) throw new MacError("The clipboard holds no image.");
    if (data.length > MAX_CLIPBOARD_IMAGE_BYTES) {
      throw new MacError(`The clipboard image is too large (${data.length} bytes).`);
    }
    return data.toString("base64");
  });
}

/** AppleScript data class for each supported image extension. */
export const IMAGE_CLASSES: Record<string, string> = {
  ".png": "PNGf",
  ".jpg": "JPEG",
  ".jpeg": "JPEG",
  ".tif": "TIFF",
  ".tiff": "TIFF",
};

/** Put the image file at `abs` (already canonicalized and guarded) on the clipboard. */
export async function setClipboardImage(client: MacClient, abs: string): Promise<void> {
  const cls = IMAGE_CLASSES[path.extname(abs).toLowerCase()];
  if (!cls) throw new MacError(`Unsupported image type '${path.extname(abs) || abs}'. Use png, jpg, jpeg, tif or tiff.`);
  await client.osaArgv(
    ["on run argv", `set the clipboard to (read (POSIX file (item 1 of argv)) as «class ${cls}»)`, "end run"],
    [abs],
  );
}

// ---- mouse ----

/** `cliclick` writes negative absolute coordinates with an `=` prefix (a bare `-` means relative). */
function coord(n: number): string {
  return n < 0 ? `=${n}` : String(n);
}

/** Press at one point, move, and release at another, with `waitMs` before the release. Needs `cliclick`. */
export async function drag(
  client: MacClient,
  from: { x: number; y: number },
  to: { x: number; y: number },
  waitMs: number,
): Promise<void> {
  await client.requireCommand("cliclick", "Mouse control", "brew install cliclick");
  const steps = [`dd:${coord(from.x)},${coord(from.y)}`];
  if (waitMs > 0) steps.push(`w:${waitMs}`);
  steps.push(`du:${coord(to.x)},${coord(to.y)}`);
  const r = await client.run("cliclick", steps);
  if (r.code !== 0) throw new MacError(`cliclick failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

/**
 * Posts one pixel-unit scroll-wheel event (wheel 1 vertical, wheel 2 horizontal; positive scrolls up /
 * left). Uses the non-variadic CGEventCreateScrollWheelEvent2, which JXA can call; the variadic
 * original is not safely callable through the ObjC bridge.
 */
const SCROLL_SCRIPT = `
ObjC.import("CoreGraphics");
function run(argv) {
  var dy = parseInt(argv[0], 10);
  var dx = parseInt(argv[1], 10);
  if (isNaN(dy) || isNaN(dx)) throw new Error("scroll amounts must be integers");
  var ev = $.CGEventCreateScrollWheelEvent2($(), 0, 2, dy, dx, 0);
  $.CGEventPost($.kCGHIDEventTap, ev);
  return JSON.stringify({ dy: dy, dx: dx });
}`;

/** Scroll by pixels at the current pointer position (so the window under the cursor receives it). */
export async function scroll(client: MacClient, dy: number, dx: number): Promise<void> {
  await client.jxaArgv(SCROLL_SCRIPT, [String(dy), String(dx)], 15_000);
}
