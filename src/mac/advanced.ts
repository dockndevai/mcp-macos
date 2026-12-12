import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MacError, type MacClient } from "./client.js";

/**
 * System introspection and configuration: privacy-permission probes, the `defaults` preference store,
 * launchd, login items and the unified log. Everything goes through `client.run` (argv, no shell) or a
 * JXA script that takes its values as argv, and every value that reaches a command line is validated
 * here first.
 */

// ---- validation ----

/** A preference domain: a reverse-DNS style name, or one of the two spellings of the global domain. Never a path. */
const DEFAULTS_DOMAIN = /^(?:-g|NSGlobalDomain|[A-Za-z0-9_][A-Za-z0-9._-]{0,199})$/;
/** A preference key. Must not start with `-`, so it can never be read as an option by `defaults`. */
const DEFAULTS_KEY = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,199}$/;
/** A launchd label. Same rule as a domain, without the global-domain literals. */
const LAUNCHD_LABEL = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,199}$/;
/** Text placed inside a `log show` predicate. No quote, backslash or wildcard can appear in it. */
const LOG_TEXT = /^[A-Za-z0-9 ._-]{1,100}$/;

export function assertDefaultsDomain(domain: string): void {
  if (!DEFAULTS_DOMAIN.test(domain)) {
    throw new MacError(
      `Invalid preference domain '${domain}'. Use a name such as com.apple.dock, or -g / NSGlobalDomain (paths are not accepted).`,
    );
  }
}

export function assertDefaultsKey(key: string): void {
  if (!DEFAULTS_KEY.test(key)) {
    throw new MacError(`Invalid preference key '${key}'. Use letters, digits, spaces and . _ - (up to 200 characters).`);
  }
}

export function assertLaunchdLabel(label: string): void {
  if (!LAUNCHD_LABEL.test(label)) {
    throw new MacError(`Invalid launchd label '${label}'. Use letters, digits and . _ - (up to 200 characters).`);
  }
}

// ---- permissions ----

export type PermissionState = "granted" | "denied" | "unknown";

export interface PermissionReport {
  permission: string;
  status: PermissionState;
  /** Tools of this server that fail without it. */
  affects: string[];
  /** Where a human grants it. */
  settings: string;
  settingsUrl: string;
  note?: string;
}

export interface HelperReport {
  name: string;
  installed: boolean;
  affects: string[];
  install: string;
}

// Both probes are pure scripts: no Apple Event is sent and no consent prompt is shown.
// `CGPreflightScreenCaptureAccess` is a C function, so JXA needs it bound by hand.
const ACCESSIBILITY_PROBE =
  'ObjC.import("ApplicationServices");\nfunction run() { return JSON.stringify($.AXIsProcessTrusted()); }';
const SCREEN_RECORDING_PROBE = [
  'ObjC.import("CoreGraphics");',
  'ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);',
  "function run() { return JSON.stringify($.CGPreflightScreenCaptureAccess()); }",
].join("\n");

/** Run a JXA probe that prints `true` or `false`. A script that cannot run is `unknown`, not `denied`. */
async function probeJxa(client: MacClient, source: string): Promise<{ status: PermissionState; note?: string }> {
  try {
    const out = await client.jxaArgv(source, [], 10_000);
    if (out === "true") return { status: "granted" };
    if (out === "false") return { status: "denied" };
    return { status: "unknown", note: `Unexpected probe output: ${out.slice(0, 80)}` };
  } catch (e) {
    return { status: "unknown", note: (e as Error).message };
  }
}

/** Full Disk Access: can the process open the TCC database for reading? The file's content is never read. */
async function probeFullDiskAccess(tccPath: string): Promise<{ status: PermissionState; note?: string }> {
  try {
    await fs.access(tccPath, fsConstants.R_OK);
    return { status: "granted" };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") return { status: "denied" };
    return { status: "unknown", note: `Could not check: ${code ?? (e as Error).message}` };
  }
}

const pane = (name: string, anchor: string) => ({
  settings: `System Settings > Privacy & Security > ${name}`,
  settingsUrl: `x-apple.systempreferences:com.apple.preference.security?${anchor}`,
});

export async function checkPermissions(
  client: MacClient,
  opts: { tccPath?: string } = {},
): Promise<{ permissions: PermissionReport[]; helpers: HelperReport[] }> {
  const tccPath = opts.tccPath ?? path.join(os.homedir(), "Library", "Application Support", "com.apple.TCC", "TCC.db");
  const [accessibility, screen, disk, cliclick] = await Promise.all([
    probeJxa(client, ACCESSIBILITY_PROBE),
    probeJxa(client, SCREEN_RECORDING_PROBE),
    probeFullDiskAccess(tccPath),
    client.hasCommand("cliclick"),
  ]);
  return {
    permissions: [
      {
        permission: "Accessibility",
        ...accessibility,
        affects: ["type_text", "key_press", "click", "move_mouse"],
        ...pane("Accessibility", "Privacy_Accessibility"),
      },
      {
        permission: "Screen Recording",
        ...screen,
        affects: ["screenshot"],
        ...pane("Screen & System Audio Recording", "Privacy_ScreenCapture"),
      },
      {
        permission: "Full Disk Access",
        ...disk,
        affects: ["read_file", "list_directory"],
        ...pane("Full Disk Access", "Privacy_AllFiles"),
      },
      {
        permission: "Automation (System Events)",
        status: "unknown",
        affects: ["list_apps", "get_frontmost_app", "list_login_items", "type_text", "key_press", "run_applescript"],
        ...pane("Automation", "Privacy_Automation"),
        note:
          "Not probed: the only check is to send an Apple Event, which shows the consent prompt. " +
          "The first tool that needs it reports a denial (error -1743) with this same pane.",
      },
    ],
    helpers: [
      { name: "cliclick", installed: cliclick, affects: ["click", "move_mouse"], install: "brew install cliclick" },
    ],
  };
}

// ---- defaults ----

/** Preference values are text and can be large (a whole domain); cap what is returned to the agent. */
const MAX_DEFAULTS_CHARS = 20_000;
const DEFAULTS_TIMEOUT_MS = 10_000;

export type DefaultsType = "string" | "bool" | "int" | "float";

export interface DefaultsEntry {
  domain: string;
  key?: string;
  /** The type `defaults read-type` reports (string, integer, boolean, dictionary, array…); only for a single key. */
  type?: string;
  value: string;
  truncated: boolean;
}

/** `Type is string` -> `string`. */
export function parseReadType(text: string): string | undefined {
  return /^Type is (.+)$/m.exec(text)?.[1]?.trim();
}

export async function readDefaults(client: MacClient, domain: string, key?: string): Promise<DefaultsEntry> {
  assertDefaultsDomain(domain);
  if (key !== undefined) assertDefaultsKey(key);
  const r = await client.run("defaults", key === undefined ? ["read", domain] : ["read", domain, key], {
    timeoutMs: DEFAULTS_TIMEOUT_MS,
  });
  if (r.code !== 0) throw new MacError(`defaults read failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  let type: string | undefined;
  if (key !== undefined) {
    const t = await client.run("defaults", ["read-type", domain, key], { timeoutMs: DEFAULTS_TIMEOUT_MS });
    if (t.code === 0) type = parseReadType(t.stdout);
  }
  const value = r.stdout.trimEnd();
  const truncated = value.length > MAX_DEFAULTS_CHARS;
  return {
    domain,
    ...(key !== undefined ? { key } : {}),
    ...(type ? { type } : {}),
    value: truncated ? value.slice(0, MAX_DEFAULTS_CHARS) : value,
    truncated,
  };
}

/** The current value of one key as `defaults read` prints it, or `undefined` when the key (or domain) does not exist. */
export async function currentDefaultsValue(client: MacClient, domain: string, key: string): Promise<string | undefined> {
  assertDefaultsDomain(domain);
  assertDefaultsKey(key);
  const r = await client.run("defaults", ["read", domain, key], { timeoutMs: DEFAULTS_TIMEOUT_MS });
  return r.code === 0 ? r.stdout.trimEnd() : undefined;
}

/** `defaults domains` prints one line of domain names separated by `, `. */
export function parseDefaultsDomains(text: string): string[] {
  return text
    .split(", ")
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

export async function listDefaultsDomains(client: MacClient): Promise<string[]> {
  const r = await client.run("defaults", ["domains"], { timeoutMs: DEFAULTS_TIMEOUT_MS });
  if (r.code !== 0) throw new MacError(`defaults domains failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return parseDefaultsDomains(r.stdout);
}

const MAX_STRING_VALUE = 2_000;

/** Validate `raw` for `type` and return the exact argument `defaults write` receives after `-<type>`. */
export function formatDefaultsValue(type: DefaultsType, raw: string | number | boolean): string {
  const text = String(raw);
  switch (type) {
    case "string":
      if (text.length > MAX_STRING_VALUE || text.includes("\0")) {
        throw new MacError(`A string value must be at most ${MAX_STRING_VALUE} characters and contain no NUL.`);
      }
      return text;
    case "bool": {
      const v = text.trim().toLowerCase();
      if (v === "true" || v === "yes" || v === "1") return "true";
      if (v === "false" || v === "no" || v === "0") return "false";
      throw new MacError(`'${text}' is not a boolean. Use true or false.`);
    }
    case "int": {
      const n = Number(text);
      if (text.trim() === "" || !Number.isSafeInteger(n)) throw new MacError(`'${text}' is not an integer.`);
      return String(n);
    }
    case "float": {
      const n = Number(text);
      if (text.trim() === "" || !Number.isFinite(n)) throw new MacError(`'${text}' is not a finite number.`);
      return String(n);
    }
  }
}

export async function writeDefaults(
  client: MacClient,
  domain: string,
  key: string,
  type: DefaultsType,
  value: string,
): Promise<void> {
  assertDefaultsDomain(domain);
  assertDefaultsKey(key);
  const r = await client.run("defaults", ["write", domain, key, `-${type}`, value], { timeoutMs: DEFAULTS_TIMEOUT_MS });
  if (r.code !== 0) throw new MacError(`defaults write failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

export async function deleteDefaultsKey(client: MacClient, domain: string, key: string): Promise<void> {
  assertDefaultsDomain(domain);
  assertDefaultsKey(key);
  const r = await client.run("defaults", ["delete", domain, key], { timeoutMs: DEFAULTS_TIMEOUT_MS });
  if (r.code !== 0) throw new MacError(`defaults delete failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

// ---- launchd ----

const LAUNCHD_TIMEOUT_MS = 10_000;

export interface LaunchdService {
  label: string;
  /** Process id, or `null` when the job is loaded but not running. */
  pid: number | null;
  /** Exit status of the last run (a negative value is the signal that ended it). */
  lastExitStatus: number;
}

/** `launchctl list` prints a `PID<TAB>Status<TAB>Label` header, then one row per job; PID is `-` when not running. */
export function parseLaunchctlList(text: string): LaunchdService[] {
  const out: LaunchdService[] = [];
  for (const line of text.split("\n")) {
    const m = /^(-|\d+)\s+(-?\d+)\s+(\S+)\s*$/.exec(line);
    if (m) out.push({ label: m[3], pid: m[1] === "-" ? null : Number(m[1]), lastExitStatus: Number(m[2]) });
  }
  return out;
}

export async function listLaunchdServices(
  client: MacClient,
  opts: { filter?: string; hideApple: boolean; limit: number },
): Promise<{ total: number; services: LaunchdService[]; truncated: boolean }> {
  const r = await client.run("launchctl", ["list"], { timeoutMs: LAUNCHD_TIMEOUT_MS });
  if (r.code !== 0) throw new MacError(`launchctl list failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  let rows = parseLaunchctlList(r.stdout);
  if (opts.hideApple) rows = rows.filter((s) => !s.label.startsWith("com.apple."));
  if (opts.filter) {
    const f = opts.filter.toLowerCase();
    rows = rows.filter((s) => s.label.toLowerCase().includes(f));
  }
  return { total: rows.length, services: rows.slice(0, opts.limit), truncated: rows.length > opts.limit };
}

export interface LaunchPlistFile {
  scope: "user-agent" | "system-agent" | "system-daemon";
  directory: string;
  /** The file name without `.plist`; by convention the launchd label. The plist itself is not parsed. */
  label: string;
}

export function launchDirectories(): Array<{ scope: LaunchPlistFile["scope"]; directory: string }> {
  return [
    { scope: "user-agent", directory: path.join(os.homedir(), "Library", "LaunchAgents") },
    { scope: "system-agent", directory: "/Library/LaunchAgents" },
    { scope: "system-daemon", directory: "/Library/LaunchDaemons" },
  ];
}

/** The `.plist` file names in the given directories (readdir only). A directory that cannot be read is skipped. */
export async function listLaunchPlists(
  dirs: Array<{ scope: LaunchPlistFile["scope"]; directory: string }>,
): Promise<LaunchPlistFile[]> {
  const out: LaunchPlistFile[] = [];
  for (const { scope, directory } of dirs) {
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (name.endsWith(".plist")) out.push({ scope, directory, label: name.slice(0, -".plist".length) });
    }
  }
  return out;
}

export type LaunchAgentAction = "start" | "stop" | "enable" | "disable";

/** The `launchctl` argv for an action on a service in the caller's own `gui/<uid>` domain. No `system/` domain, no sudo. */
export function launchctlArgs(action: LaunchAgentAction, uid: number, label: string): string[] {
  assertLaunchdLabel(label);
  const target = `gui/${uid}/${label}`;
  switch (action) {
    case "start":
      return ["kickstart", target];
    case "stop":
      return ["kill", "SIGTERM", target];
    case "enable":
      return ["enable", target];
    case "disable":
      return ["disable", target];
  }
}

export async function manageLaunchAgent(client: MacClient, action: LaunchAgentAction, label: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new MacError("Cannot determine the current user id.");
  const r = await client.run("launchctl", launchctlArgs(action, uid, label), { timeoutMs: LAUNCHD_TIMEOUT_MS });
  if (r.code !== 0) throw new MacError(`launchctl ${action} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

// ---- login items ----

export interface LoginItem {
  name: string;
  path: string;
  hidden: boolean;
}

// Documented System Events terminology: `login item` has `name`, `path` and `hidden`.
const LOGIN_ITEMS_SCRIPT = [
  "function run() {",
  '  const se = Application("System Events");',
  "  return JSON.stringify(se.loginItems().map((i) => ({ name: i.name(), path: i.path(), hidden: i.hidden() })));",
  "}",
].join("\n");

export function parseLoginItems(text: string): LoginItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new MacError("Could not read the login items list.");
  }
  if (!Array.isArray(raw)) throw new MacError("Could not read the login items list.");
  return raw.map((i) => ({
    name: String(i?.name ?? ""),
    path: String(i?.path ?? ""),
    hidden: i?.hidden === true,
  }));
}

export async function listLoginItems(client: MacClient): Promise<LoginItem[]> {
  return parseLoginItems(await client.jxaArgv(LOGIN_ITEMS_SCRIPT, [], 15_000));
}

// ---- unified log ----

const LOG_TIMEOUT_MS = 30_000;
/** `log show` can print megabytes for a wide window; this bounds what is held in memory. */
const LOG_MAX_BYTES = 8_000_000;
const MAX_LOG_LINE = 500;

/**
 * The `--predicate` for `log show`, built from validated text only. `log` parses the predicate with its
 * own syntax, so the values are limited to characters that cannot close the quoted string.
 */
export function buildLogPredicate(opts: { process?: string; contains?: string }): string {
  const parts: string[] = [];
  if (opts.process !== undefined) {
    if (!LOG_TEXT.test(opts.process)) throw new MacError("Invalid process name. Use letters, digits, spaces and . _ -");
    parts.push(`process == "${opts.process}"`);
  }
  if (opts.contains !== undefined) {
    if (!LOG_TEXT.test(opts.contains)) throw new MacError("Invalid search text. Use letters, digits, spaces and . _ -");
    parts.push(`eventMessage CONTAINS[c] "${opts.contains}"`);
  }
  if (parts.length === 0) throw new MacError("Give a process name, a search text, or both.");
  return parts.join(" AND ");
}

/** Drop the banner lines `log show` prints around the entries. */
export function parseLogLines(text: string): string[] {
  return text
    .split("\n")
    .filter((l) => l.trim() !== "" && !/^(Timestamp\s|Filtering the log data|Skipping )/.test(l))
    .map((l) => (l.length > MAX_LOG_LINE ? `${l.slice(0, MAX_LOG_LINE)}…` : l));
}

export async function queryLogs(
  client: MacClient,
  opts: { minutes: number; process?: string; contains?: string; limit: number },
): Promise<{ minutes: number; predicate: string; lines: string[]; truncated: boolean }> {
  const predicate = buildLogPredicate(opts);
  const r = await client.run(
    "log",
    ["show", "--style", "compact", "--last", `${opts.minutes}m`, "--predicate", predicate],
    { timeoutMs: LOG_TIMEOUT_MS, maxBytes: LOG_MAX_BYTES },
  );
  if (r.timedOut) throw new MacError("log show timed out; narrow the window or the filter.");
  if (r.code !== 0) throw new MacError(`log show failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  const all = parseLogLines(r.stdout);
  return {
    minutes: opts.minutes,
    predicate,
    lines: all.slice(-opts.limit),
    // Either the newest lines were dropped by the limit, or the output hit the byte cap before the end.
    truncated: all.length > opts.limit || r.stdout.length >= LOG_MAX_BYTES,
  };
}
