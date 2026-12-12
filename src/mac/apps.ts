import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MacClient, MacError } from "./client.js";

/**
 * Personal-data apps (Shortcuts, Calendar, Reminders, Notes, Contacts, Safari/Chrome) and speech.
 *
 * Every app is driven with JXA through `client.jxaArgv`: the script source below is a fixed constant and
 * every user value (names, queries, dates, text) travels as one JSON-encoded argv element, so nothing the
 * caller sends can change what the script does. Dates are ISO 8601 strings validated by the tool layer and
 * turned into `Date` objects inside the script. Calendar, Reminders and Notes are slow on large libraries,
 * so each query is bounded (a date range or a `limit`) and given a generous timeout.
 */

/** Calendar, Reminders and Notes can take a while to answer on a large library. */
export const SLOW_APP_TIMEOUT_MS = 90_000;
/** Longest text `say` will speak, and how long it may talk before it is stopped. */
export const SAY_MAX_CHARS = 2000;
export const SAY_TIMEOUT_MS = 120_000;
/** Longest note body returned by `search_notes` with `full: true`, per note and across the whole result. */
export const NOTE_FULL_MAX_CHARS = 20_000;
export const NOTE_TOTAL_MAX_CHARS = 60_000;
/** Longest snippet returned for a note when the full body was not asked for. */
export const NOTE_SNIPPET_MAX_CHARS = 300;
export const CONTACTS_MAX = 25;
export const CALENDAR_MAX_SPAN_DAYS = 62;
export const SHORTCUT_TIMEOUT_MS = 120_000;

export type Browser = "safari" | "chrome";
export const BROWSER_APP: Record<Browser, string> = { safari: "Safari", chrome: "Google Chrome" };

export interface CalendarEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  calendar: string;
  location: string | null;
}

export interface ReminderItem {
  name: string;
  due: string | null;
  list: string;
  completed: boolean;
}

export interface NoteHit {
  name: string;
  folder: string | null;
  modified: string | null;
  snippet: string;
  truncated: boolean;
}

export interface ContactHit {
  name: string;
  organization: string | null;
  phones: string[];
  emails: string[];
}

export interface BrowserTab {
  browser: Browser;
  title: string;
  url: string;
}

/** Parse the JSON a script printed; a cut-off result (output cap) is reported instead of crashing. */
export function parseScriptJson<T>(out: string, what: string): T {
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new MacError(`${what} returned output that could not be read (it may have been cut off by the output limit); narrow the query.`);
  }
}

/** Run a JXA script with one JSON-encoded argument object and parse its JSON answer. */
async function runJxa<T>(client: MacClient, source: string, params: unknown, what: string, timeoutMs = SLOW_APP_TIMEOUT_MS): Promise<T> {
  const out = await client.jxaArgv(source, [JSON.stringify(params)], timeoutMs);
  return parseScriptJson<T>(out, what);
}

// ---- Shortcuts ----

/** One shortcut name per line (`shortcuts list`), optionally filtered case-insensitively. */
export function parseShortcutList(text: string, filter?: string): string[] {
  const f = filter?.toLowerCase();
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && (!f || l.toLowerCase().includes(f)));
}

export async function listShortcuts(client: MacClient, filter?: string): Promise<string[]> {
  const r = await client.run("shortcuts", ["list"], { timeoutMs: 30_000 });
  if (r.timedOut) throw new MacError("`shortcuts list` timed out.");
  if (r.code !== 0) throw new MacError(`shortcuts list failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return parseShortcutList(r.stdout, filter);
}

/**
 * Run a shortcut by name. Optional text input is written to a private temp file and passed with
 * `--input-path`; the output is collected from `--output-path` (falling back to stdout). The temp
 * directory is always removed afterwards.
 */
export async function runShortcut(
  client: MacClient,
  name: string,
  input?: string,
  maxOutputBytes = 100_000,
): Promise<{ code: number | null; timedOut: boolean; output: string; stderr: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-macos-shortcut-"));
  try {
    const args = ["run", name];
    if (input !== undefined) {
      const inFile = path.join(dir, "input.txt");
      await fs.writeFile(inFile, input, { encoding: "utf8", mode: 0o600 });
      args.push("--input-path", inFile);
    }
    const outFile = path.join(dir, "output");
    args.push("--output-path", outFile);
    const r = await client.run("shortcuts", args, { timeoutMs: SHORTCUT_TIMEOUT_MS });
    let output = r.stdout;
    try {
      const buf = await fs.readFile(outFile);
      if (buf.includes(0)) output = `[binary output, ${buf.length} bytes]`;
      else output = buf.subarray(0, maxOutputBytes).toString("utf8");
    } catch {
      // The shortcut produced no output file; stdout (if any) is the result.
    }
    return { code: r.code, timedOut: r.timedOut, output: output.slice(0, maxOutputBytes), stderr: r.stderr.trim() };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---- Calendar ----

const CALENDAR_LIST_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Calendar");
  var from = new Date(p.from), to = new Date(p.to);
  var cals = app.calendars();
  var out = [];
  for (var i = 0; i < cals.length && out.length < p.limit; i++) {
    var cal = cals[i];
    var cname = cal.name();
    if (p.calendar && cname !== p.calendar) continue;
    var evs = cal.events.whose({ _and: [
      { startDate: { _greaterThan: from } },
      { startDate: { _lessThan: to } }
    ] });
    var titles = evs.summary(), starts = evs.startDate(), ends = evs.endDate();
    var allDay = evs.alldayEvent(), locs = evs.location();
    for (var j = 0; j < titles.length && out.length < p.limit; j++) {
      out.push({
        title: titles[j],
        start: starts[j].toISOString(),
        end: ends[j].toISOString(),
        allDay: !!allDay[j],
        calendar: cname,
        location: locs[j] || null
      });
    }
  }
  out.sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : 0; });
  return JSON.stringify(out);
}`;

export async function listCalendarEvents(
  client: MacClient,
  p: { from: string; to: string; calendar?: string; limit: number },
): Promise<CalendarEvent[]> {
  return runJxa<CalendarEvent[]>(client, CALENDAR_LIST_JXA, p, "Calendar");
}

const CALENDAR_CREATE_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Calendar");
  var cal = null;
  if (p.calendar) {
    cal = app.calendars.byName(p.calendar);
    try { cal.name(); } catch (e) { throw new Error("No calendar named '" + p.calendar + "'."); }
  } else {
    var all = app.calendars();
    for (var i = 0; i < all.length; i++) { if (all[i].writable()) { cal = all[i]; break; } }
    if (!cal) throw new Error("No writable calendar found.");
  }
  var props = { summary: p.title, startDate: new Date(p.start), endDate: new Date(p.end), alldayEvent: p.allDay };
  if (p.location) props.location = p.location;
  if (p.notes) props.description = p.notes;
  var ev = app.Event(props);
  cal.events.push(ev);
  return JSON.stringify({ calendar: cal.name(), uid: ev.uid() });
}`;

export async function createCalendarEvent(
  client: MacClient,
  p: { title: string; start: string; end: string; allDay: boolean; calendar?: string; location?: string; notes?: string },
): Promise<{ calendar: string; uid: string }> {
  return runJxa(client, CALENDAR_CREATE_JXA, p, "Calendar");
}

// ---- Reminders ----

const REMINDERS_LIST_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Reminders");
  var lists = app.lists();
  var out = [];
  for (var i = 0; i < lists.length && out.length < p.limit; i++) {
    var l = lists[i];
    var lname = l.name();
    if (p.list && lname !== p.list) continue;
    var rs = p.includeCompleted ? l.reminders : l.reminders.whose({ completed: false });
    var names = rs.name(), dues = rs.dueDate(), done = rs.completed();
    for (var j = 0; j < names.length && out.length < p.limit; j++) {
      out.push({ name: names[j], due: dues[j] ? dues[j].toISOString() : null, list: lname, completed: !!done[j] });
    }
  }
  return JSON.stringify(out);
}`;

export async function listReminders(
  client: MacClient,
  p: { list?: string; includeCompleted: boolean; limit: number },
): Promise<ReminderItem[]> {
  return runJxa<ReminderItem[]>(client, REMINDERS_LIST_JXA, p, "Reminders");
}

const REMINDER_CREATE_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Reminders");
  var list;
  if (p.list) {
    list = app.lists.byName(p.list);
    try { list.name(); } catch (e) { throw new Error("No reminders list named '" + p.list + "'."); }
  } else {
    list = app.defaultList();
  }
  var props = { name: p.name };
  if (p.due) props.dueDate = new Date(p.due);
  if (p.notes) props.body = p.notes;
  var r = app.Reminder(props);
  list.reminders.push(r);
  return JSON.stringify({ list: list.name(), name: p.name, due: p.due || null });
}`;

export async function createReminder(
  client: MacClient,
  p: { name: string; due?: string; list?: string; notes?: string },
): Promise<{ list: string; name: string; due: string | null }> {
  return runJxa(client, REMINDER_CREATE_JXA, p, "Reminders");
}

const REMINDER_COMPLETE_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Reminders");
  var lists = app.lists();
  var hits = [];
  for (var i = 0; i < lists.length; i++) {
    var l = lists[i];
    var lname = l.name();
    if (p.list && lname !== p.list) continue;
    var found = l.reminders.whose({ _and: [{ name: p.name }, { completed: false }] })();
    for (var j = 0; j < found.length; j++) hits.push({ reminder: found[j], list: lname });
  }
  if (hits.length === 0) return JSON.stringify({ status: "not_found" });
  if (hits.length > 1) {
    return JSON.stringify({
      status: "ambiguous",
      candidates: hits.map(function (h) {
        var d = h.reminder.dueDate();
        return { name: h.reminder.name(), list: h.list, due: d ? d.toISOString() : null };
      })
    });
  }
  hits[0].reminder.completed = true;
  return JSON.stringify({ status: "completed", name: p.name, list: hits[0].list });
}`;

export type CompleteReminderResult =
  | { status: "completed"; name: string; list: string }
  | { status: "not_found" }
  | { status: "ambiguous"; candidates: Array<{ name: string; list: string; due: string | null }> };

export async function completeReminder(client: MacClient, p: { name: string; list?: string }): Promise<CompleteReminderResult> {
  return runJxa<CompleteReminderResult>(client, REMINDER_COMPLETE_JXA, p, "Reminders");
}

// ---- Notes ----

const NOTES_SEARCH_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Notes");
  var res = app.notes.whose({ _or: [
    { name: { _contains: p.query } },
    { plaintext: { _contains: p.query } }
  ] });
  var n = Math.min(res.length, p.limit);
  var out = [];
  var budget = p.totalMax;
  for (var i = 0; i < n && budget > 0; i++) {
    var note = res[i];
    try {
      var text = note.plaintext() || "";
      var max = p.full ? Math.min(p.fullMax, budget) : p.snippetMax;
      var folder = null;
      try { folder = note.container().name(); } catch (e) {}
      var mod = note.modificationDate();
      var piece = text.length > max ? text.slice(0, max) : text;
      budget -= piece.length;
      out.push({
        name: note.name(),
        folder: folder,
        modified: mod ? mod.toISOString() : null,
        snippet: piece,
        truncated: text.length > max
      });
    } catch (e) {
      // A locked or unreadable note is skipped.
    }
  }
  return JSON.stringify(out);
}`;

export async function searchNotes(
  client: MacClient,
  p: { query: string; limit: number; full: boolean },
): Promise<NoteHit[]> {
  return runJxa<NoteHit[]>(
    client,
    NOTES_SEARCH_JXA,
    { ...p, snippetMax: NOTE_SNIPPET_MAX_CHARS, fullMax: NOTE_FULL_MAX_CHARS, totalMax: NOTE_TOTAL_MAX_CHARS },
    "Notes",
  );
}

const NOTE_CREATE_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Notes");
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  var html = "<div><h1>" + esc(p.title) + "</h1></div>" +
    p.body.split(/\\r?\\n/).map(function (l) { return "<div>" + (l === "" ? "<br>" : esc(l)) + "</div>"; }).join("");
  var target = app;
  var folderName = null;
  if (p.folder) {
    target = app.folders.byName(p.folder);
    try { folderName = target.name(); } catch (e) { throw new Error("No notes folder named '" + p.folder + "'."); }
  }
  var note = app.Note({ name: p.title, body: html });
  target.notes.push(note);
  return JSON.stringify({ name: p.title, folder: folderName });
}`;

/** Exposed so tests can check the HTML escaping lives in the script and not in caller-built markup. */
export const NOTE_CREATE_SOURCE = NOTE_CREATE_JXA;

export async function createNote(
  client: MacClient,
  p: { title: string; body: string; folder?: string },
): Promise<{ name: string; folder: string | null }> {
  return runJxa(client, NOTE_CREATE_JXA, p, "Notes");
}

// ---- Contacts ----

const CONTACTS_SEARCH_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application("Contacts");
  var res = app.people.whose({ name: { _contains: p.query } });
  var n = Math.min(res.length, p.limit);
  var out = [];
  for (var i = 0; i < n; i++) {
    var person = res[i];
    try {
      out.push({
        name: person.name(),
        organization: person.organization() || null,
        phones: person.phones().map(function (x) { return x.value(); }),
        emails: person.emails().map(function (x) { return x.value(); })
      });
    } catch (e) {}
  }
  return JSON.stringify(out);
}`;

export async function searchContacts(client: MacClient, p: { query: string; limit: number }): Promise<ContactHit[]> {
  return runJxa<ContactHit[]>(client, CONTACTS_SEARCH_JXA, p, "Contacts");
}

// ---- Browser ----

const BROWSER_TAB_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  var app = Application(p.app);
  if (!app.running()) return JSON.stringify({ running: false });
  if (app.windows.length === 0) return JSON.stringify({ running: true, tab: null });
  var win = app.windows[0];
  var tab = p.kind === "safari" ? win.currentTab() : win.activeTab();
  var title = p.kind === "safari" ? tab.name() : tab.title();
  return JSON.stringify({ running: true, tab: { title: title || "", url: tab.url() || "" } });
}`;

/** Is the browser running? Asked first so reading a tab never launches an app as a side effect. */
export async function getBrowserTab(client: MacClient, browser: Browser): Promise<BrowserTab | "not_running" | "no_window"> {
  const r = await runJxa<{ running: boolean; tab?: { title: string; url: string } | null }>(
    client,
    BROWSER_TAB_JXA,
    { app: BROWSER_APP[browser], kind: browser },
    BROWSER_APP[browser],
    30_000,
  );
  if (!r.running) return "not_running";
  if (!r.tab) return "no_window";
  return { browser, ...r.tab };
}

const BROWSER_RUNNING_JXA = `
function run(argv) {
  var p = JSON.parse(argv[0]);
  return JSON.stringify(p.apps.map(function (a) { return Application(a).running(); }));
}`;

/** Which of the browsers are running right now (without launching any). */
export async function runningBrowsers(client: MacClient, order: Browser[]): Promise<Browser[]> {
  const flags = await runJxa<boolean[]>(client, BROWSER_RUNNING_JXA, { apps: order.map((b) => BROWSER_APP[b]) }, "Browser check", 15_000);
  return order.filter((_, i) => flags[i]);
}

/** Open an http(s) URL in a specific browser (a new tab in its front window). */
export async function openUrlInBrowser(client: MacClient, url: string, browser: Browser): Promise<void> {
  const r = await client.run("open", ["-a", BROWSER_APP[browser], url]);
  if (r.code !== 0) throw new MacError(`open failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

// ---- Speech ----

export const SAY_VOICE_PATTERN = /^[A-Za-z][A-Za-z0-9 ()-]{0,40}$/;

/** Speak text with `/usr/bin/say`. The text is one argv element after `--`, so it can never be read as an option. */
export async function speak(client: MacClient, text: string, voice?: string, rate?: number): Promise<void> {
  const args: string[] = [];
  if (voice) args.push("-v", voice);
  if (rate !== undefined) args.push("-r", String(rate));
  args.push("--", text);
  const r = await client.run("/usr/bin/say", args, { timeoutMs: SAY_TIMEOUT_MS });
  if (r.timedOut) throw new MacError("say timed out and was stopped.");
  if (r.code !== 0) throw new MacError(`say failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}
