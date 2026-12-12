import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { MacError, type MacClient } from "./client.js";

/**
 * Windows, menus and installed apps. Window and menu access goes through System Events (JXA) and so needs
 * the Accessibility permission. Every user-supplied value (app name, title, index, coordinates) reaches
 * the script as argv; the script sources below are constants.
 */

export interface Point {
  x: number;
  y: number;
}
export interface Size {
  width: number;
  height: number;
}
export type Rect = Point & Size;

export interface WindowInfo {
  app: string;
  title: string;
  /** 1-based position in the app's window list, usable as `index` in the window tools. */
  index: number;
  position: Point | null;
  size: Size | null;
  minimized: boolean | null;
  fullscreen: boolean | null;
}

export interface MenuItemInfo {
  title: string;
  enabled: boolean | null;
  hasSubmenu: boolean;
}

export interface InstalledApp {
  name: string;
  path: string;
}

/** Which window of which app a tool acts on. No app = the frontmost app; no title and no index = its front window. */
export interface WindowTarget {
  app?: string;
  title?: string;
  /** 1-based. */
  index?: number;
}

export type WindowState = "minimize" | "restore" | "fullscreen" | "exit_fullscreen";
export type TilePosition = "left" | "right" | "top" | "bottom" | "maximize" | "center";

const SCRIPT_TIMEOUT_MS = 20_000;

// ---- shared JXA helpers (constant source; inputs arrive through argv) ----

const JXA_HELPERS = `
function str(read) { try { var v = read(); return v === null || v === undefined ? "" : String(v); } catch (e) { return ""; } }
function flag(read) { try { var v = read(); return v === null || v === undefined ? null : !!v; } catch (e) { return null; } }
function pickProcess(se, app) {
  if (app) {
    var p = se.processes.byName(app);
    try { p.name(); } catch (e) { return null; }
    return p;
  }
  var front = se.processes.whose({ frontmost: true })();
  return front.length ? front[0] : null;
}
function pickWindow(proc, title, index) {
  var wins = proc.windows();
  var titles = wins.map(function (w) { return str(function () { return w.name(); }); });
  var i = 0;
  if (title) {
    var hits = [];
    titles.forEach(function (t, n) { if (t === title) hits.push(n); });
    if (hits.length === 0) return { error: "not_found", titles: titles };
    if (hits.length === 1) i = hits[0];
    else if (index >= 1 && hits.indexOf(index - 1) >= 0) i = index - 1;
    else return { error: "ambiguous", titles: titles };
  } else if (index) {
    if (index < 1 || index > wins.length) return { error: "not_found", titles: titles };
    i = index - 1;
  } else if (wins.length === 0) {
    return { error: "no_windows", titles: titles };
  }
  return { win: wins[i], title: titles[i], index: i + 1 };
}
`;

/** Script that resolves the window from argv[0..2] (app, title, index) and then runs `body` on `proc` / `found`. */
function windowActionScript(body: string): string {
  return `${JXA_HELPERS}
function run(argv) {
  var app = argv[0], title = argv[1], index = argv[2] ? parseInt(argv[2], 10) : 0;
  var se = Application("System Events");
  var proc = pickProcess(se, app);
  if (!proc) return JSON.stringify({ error: "no_app" });
  var found = pickWindow(proc, title, index);
  if (found.error) return JSON.stringify({ error: found.error, titles: found.titles, app: proc.name() });
  ${body}
  return JSON.stringify({ ok: true, app: proc.name(), title: found.title, index: found.index,
    position: found.win.position(), size: found.win.size() });
}`;
}

const FOCUS_SCRIPT = windowActionScript(`
  found.win.actions.byName("AXRaise").perform();
  proc.frontmost = true;`);

const MOVE_RESIZE_SCRIPT = windowActionScript(`
  if (argv[3] !== "") found.win.position = [parseInt(argv[3], 10), parseInt(argv[4], 10)];
  if (argv[5] !== "") found.win.size = [parseInt(argv[5], 10), parseInt(argv[6], 10)];`);

const WINDOW_STATE_SCRIPT = windowActionScript(`
  found.win.attributes.byName(argv[3]).value = (argv[4] === "true");`);

const LIST_WINDOWS_SCRIPT = `${JXA_HELPERS}
function run(argv) {
  var app = argv[0], limit = parseInt(argv[1], 10);
  var se = Application("System Events");
  var procs;
  if (app) {
    var one = pickProcess(se, app);
    if (!one) return JSON.stringify({ error: "no_app" });
    procs = [one];
  } else {
    procs = se.processes.whose({ backgroundOnly: false })();
  }
  var out = [], truncated = false;
  for (var p = 0; p < procs.length && !truncated; p++) {
    var wins = [], name = str(function () { return procs[p].name(); });
    try { wins = procs[p].windows(); } catch (e) { continue; }
    for (var n = 0; n < wins.length; n++) {
      if (out.length >= limit) { truncated = true; break; }
      var w = wins[n], pos = null, size = null;
      try { var a = w.position(); pos = { x: a[0], y: a[1] }; } catch (e) {}
      try { var b = w.size(); size = { width: b[0], height: b[1] }; } catch (e) {}
      out.push({
        app: name,
        title: str(function () { return w.name(); }),
        index: n + 1,
        position: pos,
        size: size,
        minimized: flag(function () { return w.attributes.byName("AXMinimized").value(); }),
        fullscreen: flag(function () { return w.attributes.byName("AXFullScreen").value(); })
      });
    }
  }
  return JSON.stringify({ windows: out, truncated: truncated });
}`;

const LIST_MENU_ITEMS_SCRIPT = `${JXA_HELPERS}
function run(argv) {
  var app = argv[0], menu = argv[1], limit = parseInt(argv[2], 10);
  var se = Application("System Events");
  var proc = pickProcess(se, app);
  if (!proc) return JSON.stringify({ error: "no_app" });
  var bar = proc.menuBars[0];
  var barItems = bar.menuBarItems();
  var menus = barItems.map(function (m) { return str(function () { return m.name(); }); });
  if (!menu) {
    return JSON.stringify({ app: proc.name(), menus: menus.slice(0, limit), items: null, truncated: menus.length > limit });
  }
  var at = menus.indexOf(menu);
  if (at < 0) return JSON.stringify({ error: "no_menu", app: proc.name(), menus: menus });
  var items = barItems[at].menus[0].menuItems();
  var out = items.slice(0, limit).map(function (mi) {
    return {
      title: str(function () { return mi.name(); }),
      enabled: flag(function () { return mi.enabled(); }),
      hasSubmenu: (function () { try { return mi.menus().length > 0; } catch (e) { return false; } })()
    };
  });
  return JSON.stringify({ app: proc.name(), menus: menus, menu: menu, items: out, truncated: items.length > limit });
}`;

const CLICK_MENU_ITEM_SCRIPT = `${JXA_HELPERS}
function titlesOf(list) { return list.map(function (m) { return str(function () { return m.name(); }); }); }
function run(argv) {
  var app = argv[0], menu = argv[1], item = argv[2], sub = argv[3];
  var se = Application("System Events");
  var proc = pickProcess(se, app);
  if (!proc) return JSON.stringify({ error: "no_app" });
  var barItems = proc.menuBars[0].menuBarItems();
  var menus = titlesOf(barItems);
  var m = menus.indexOf(menu);
  if (m < 0) return JSON.stringify({ error: "no_menu", app: proc.name(), available: menus });
  var items = barItems[m].menus[0].menuItems();
  var names = titlesOf(items);
  var i = names.indexOf(item);
  if (i < 0) return JSON.stringify({ error: "no_item", app: proc.name(), available: names });
  var target = items[i];
  if (sub) {
    var subs = target.menus[0].menuItems();
    var subNames = titlesOf(subs);
    var s = subNames.indexOf(sub);
    if (s < 0) return JSON.stringify({ error: "no_submenu_item", app: proc.name(), available: subNames });
    target = subs[s];
  }
  if (target.enabled() === false) return JSON.stringify({ error: "disabled", app: proc.name() });
  target.click();
  return JSON.stringify({ ok: true, app: proc.name() });
}`;

/** Visible area of the main screen (below the menu bar, beside the Dock) in top-left-origin points. */
const SCREEN_BOUNDS_SCRIPT = `ObjC.import("AppKit");
function run() {
  var screens = $.NSScreen.screens;
  if (!screens || screens.count === 0) return JSON.stringify({ error: "no_screen" });
  var primary = screens.objectAtIndex(0).frame;
  var main = $.NSScreen.mainScreen;
  var v = (main && main.visibleFrame) || screens.objectAtIndex(0).visibleFrame;
  return JSON.stringify({
    x: v.origin.x,
    y: primary.size.height - (v.origin.y + v.size.height),
    width: v.size.width,
    height: v.size.height
  });
}`;

// ---- helpers ----

function parseJson(out: string, what: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(out);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new MacError(`Unexpected output while ${what}.`);
}

const targetArgv = (t: WindowTarget): string[] => [t.app ?? "", t.title ?? "", t.index === undefined ? "" : String(t.index)];

const quoteList = (titles: unknown): string =>
  Array.isArray(titles) && titles.length > 0
    ? titles.map((t, i) => `${i + 1}: ${JSON.stringify(String(t))}`).join(", ")
    : "(none)";

/** Turn the `error` field a script reported into a MacError that lists what is available. */
function raiseScriptError(r: Record<string, unknown>, target: WindowTarget): never {
  const app = typeof r.app === "string" ? r.app : (target.app ?? "the frontmost app");
  const available = quoteList(r.titles ?? r.available ?? r.menus);
  switch (r.error) {
    case "no_app":
      throw new MacError(
        target.app
          ? `No running app named ${JSON.stringify(target.app)}. Use list_apps for the exact names.`
          : "There is no frontmost app.",
      );
    case "no_windows":
      throw new MacError(`${app} has no windows.`);
    case "not_found":
      throw new MacError(`No window of ${app} matches. Available windows: ${available}.`);
    case "ambiguous":
      throw new MacError(
        `Several windows of ${app} are titled ${JSON.stringify(target.title)}; pass \`index\`. Available windows: ${available}.`,
      );
    case "no_menu":
      throw new MacError(`${app} has no menu with that title. Available menus: ${available}.`);
    case "no_item":
    case "no_submenu_item":
      throw new MacError(`No such menu item in ${app}. Available items: ${available}.`);
    case "disabled":
      throw new MacError(`That menu item of ${app} is disabled.`);
    case "no_screen":
      throw new MacError("No screen is available to measure.");
    default:
      throw new MacError(`Unexpected response from System Events: ${JSON.stringify(r.error)}.`);
  }
}

// ---- parsers ----

/** Parse the JSON printed by the list_windows script. */
export function parseWindowList(out: string, target: WindowTarget = {}): { windows: WindowInfo[]; truncated: boolean } {
  const r = parseJson(out, "listing windows");
  if (r.error) raiseScriptError(r, target);
  if (!Array.isArray(r.windows)) throw new MacError("Unexpected output while listing windows.");
  return { windows: r.windows as WindowInfo[], truncated: r.truncated === true };
}

/** Parse the JSON printed by the list_menu_items script. */
export function parseMenuList(
  out: string,
  target: WindowTarget = {},
): { app: string; menus: string[]; menu?: string; items?: MenuItemInfo[]; truncated: boolean } {
  const r = parseJson(out, "listing menus");
  if (r.error) raiseScriptError(r, target);
  const menus = Array.isArray(r.menus) ? (r.menus as string[]) : [];
  return {
    app: String(r.app ?? ""),
    menus,
    ...(Array.isArray(r.items) ? { menu: String(r.menu ?? ""), items: r.items as MenuItemInfo[] } : {}),
    truncated: r.truncated === true,
  };
}

// ---- system calls ----

export async function listWindows(
  client: MacClient,
  opts: { app?: string; limit: number },
): Promise<{ windows: WindowInfo[]; truncated: boolean }> {
  const out = await client.jxaArgv(LIST_WINDOWS_SCRIPT, [opts.app ?? "", String(opts.limit)], SCRIPT_TIMEOUT_MS);
  return parseWindowList(out, { app: opts.app });
}

export async function listMenuItems(
  client: MacClient,
  opts: { app?: string; menu?: string; limit: number },
): Promise<ReturnType<typeof parseMenuList>> {
  const out = await client.jxaArgv(LIST_MENU_ITEMS_SCRIPT, [opts.app ?? "", opts.menu ?? "", String(opts.limit)], SCRIPT_TIMEOUT_MS);
  return parseMenuList(out, { app: opts.app });
}

export interface WindowResult {
  app: string;
  title: string;
  index: number;
  position: [number, number];
  size: [number, number];
}

async function runWindowScript(client: MacClient, script: string, target: WindowTarget, extra: string[]): Promise<WindowResult> {
  const out = await client.jxaArgv(script, [...targetArgv(target), ...extra], SCRIPT_TIMEOUT_MS);
  const r = parseJson(out, "resolving the window");
  if (r.error) raiseScriptError(r, target);
  return r as unknown as WindowResult;
}

/** Raise a window (`AXRaise`) and make its app frontmost. */
export const focusWindow = (client: MacClient, target: WindowTarget): Promise<WindowResult> =>
  runWindowScript(client, FOCUS_SCRIPT, target, []);

/** Set the position and/or size of a window. Either part may be omitted. */
export function moveResizeWindow(
  client: MacClient,
  target: WindowTarget,
  change: { position?: Point; size?: Size },
): Promise<WindowResult> {
  const p = change.position;
  const s = change.size;
  return runWindowScript(client, MOVE_RESIZE_SCRIPT, target, [
    p ? String(p.x) : "",
    p ? String(p.y) : "",
    s ? String(s.width) : "",
    s ? String(s.height) : "",
  ]);
}

const STATE_ATTRIBUTES: Record<WindowState, { attribute: string; value: boolean }> = {
  minimize: { attribute: "AXMinimized", value: true },
  restore: { attribute: "AXMinimized", value: false },
  fullscreen: { attribute: "AXFullScreen", value: true },
  exit_fullscreen: { attribute: "AXFullScreen", value: false },
};

/** Minimize / restore or enter / leave full screen, through the window's accessibility attributes. */
export function setWindowState(client: MacClient, target: WindowTarget, action: WindowState): Promise<WindowResult> {
  const { attribute, value } = STATE_ATTRIBUTES[action];
  return runWindowScript(client, WINDOW_STATE_SCRIPT, target, [attribute, String(value)]);
}

/** Visible bounds of the main screen (menu bar and Dock excluded), top-left origin. */
export async function mainScreenBounds(client: MacClient): Promise<Rect> {
  const r = parseJson(await client.jxaArgv(SCREEN_BOUNDS_SCRIPT, [], SCRIPT_TIMEOUT_MS), "measuring the screen");
  if (r.error) raiseScriptError(r, {});
  const { x, y, width, height } = r as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new MacError("Unexpected output while measuring the screen.");
  }
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

/** The rectangle a tiled window should take inside `bounds`. `center` is a 60% x 60% window in the middle. */
export function tileRect(bounds: Rect, position: TilePosition): Rect {
  const x = Math.round(bounds.x);
  const y = Math.round(bounds.y);
  const w = Math.round(bounds.width);
  const h = Math.round(bounds.height);
  const halfW = Math.floor(w / 2);
  const halfH = Math.floor(h / 2);
  switch (position) {
    case "left":
      return { x, y, width: halfW, height: h };
    case "right":
      return { x: x + halfW, y, width: w - halfW, height: h };
    case "top":
      return { x, y, width: w, height: halfH };
    case "bottom":
      return { x, y: y + halfH, width: w, height: h - halfH };
    case "maximize":
      return { x, y, width: w, height: h };
    case "center": {
      const cw = Math.round(w * 0.6);
      const ch = Math.round(h * 0.6);
      return { x: x + Math.round((w - cw) / 2), y: y + Math.round((h - ch) / 2), width: cw, height: ch };
    }
  }
}

/** Click a menu bar item by path: menu title, item title and, optionally, an item of its submenu. */
export async function clickMenuItem(
  client: MacClient,
  opts: { app?: string; menu: string; item: string; submenu?: string },
): Promise<{ app: string }> {
  const out = await client.jxaArgv(
    CLICK_MENU_ITEM_SCRIPT,
    [opts.app ?? "", opts.menu, opts.item, opts.submenu ?? ""],
    SCRIPT_TIMEOUT_MS,
  );
  const r = parseJson(out, "clicking the menu item");
  if (r.error) raiseScriptError(r, { app: opts.app });
  return { app: String(r.app ?? "") };
}

// ---- installed apps (filesystem only) ----

export function defaultAppRoots(home: string = homedir()): string[] {
  return ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", join(home, "Applications")];
}

async function appBundlesIn(dir: string, descend: boolean): Promise<InstalledApp[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: InstalledApp[] = [];
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.name.endsWith(".app") && (e.isDirectory() || e.isSymbolicLink())) {
      found.push({ name: basename(e.name, ".app"), path });
    } else if (descend && e.isDirectory() && !e.name.startsWith(".")) {
      found.push(...(await appBundlesIn(path, false)));
    }
  }
  return found;
}

/**
 * `.app` bundles in the standard application folders (one level, plus one level of subfolders), sorted by
 * name. Reads directories only; nothing is launched and no Apple Events are sent.
 */
export async function listInstalledApps(opts: {
  filter?: string;
  limit: number;
  roots?: string[];
  /** Drops bundles whose path the caller may not see (the path allowlist). */
  allow?: (path: string) => boolean;
}): Promise<{ apps: InstalledApp[]; total: number; truncated: boolean }> {
  const byPath = new Map<string, InstalledApp>();
  for (const root of opts.roots ?? defaultAppRoots()) {
    for (const app of await appBundlesIn(root, true)) byPath.set(app.path, app);
  }
  const needle = opts.filter?.toLowerCase();
  const all = [...byPath.values()]
    .filter((a) => opts.allow?.(a.path) ?? true)
    .filter((a) => !needle || a.name.toLowerCase().includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.path.localeCompare(b.path));
  return { apps: all.slice(0, opts.limit), total: all.length, truncated: all.length > opts.limit };
}
