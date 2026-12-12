import { z } from "zod";
import {
  CALENDAR_MAX_SPAN_DAYS,
  CONTACTS_MAX,
  NOTE_FULL_MAX_CHARS,
  SAY_MAX_CHARS,
  SAY_VOICE_PATTERN,
  completeReminder,
  createCalendarEvent,
  createNote,
  createReminder,
  getBrowserTab,
  listCalendarEvents,
  listReminders,
  listShortcuts,
  openUrlInBrowser,
  runShortcut,
  runningBrowsers,
  searchContacts,
  searchNotes,
  speak,
  type Browser,
} from "../mac/apps.js";
import { MacError } from "../mac/client.js";
import type { ToolDef } from "./types.js";
import { jsonResult, textResult } from "./types.js";

const DAY_MS = 86_400_000;
const isoDate = z.string().datetime({ offset: true });
const browserEnum = z.enum(["safari", "chrome"]);

/** Resolve the optional `from` / `to` of a calendar query: default now → +7 days, at most 62 days wide. */
function resolveRange(from?: string, to?: string): { from: string; to: string } {
  const start = from ? new Date(from) : new Date();
  const end = to ? new Date(to) : new Date(start.getTime() + 7 * DAY_MS);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new MacError("`from` and `to` must be ISO 8601 dates.");
  if (end <= start) throw new MacError("`to` must be after `from`.");
  if (end.getTime() - start.getTime() > CALENDAR_MAX_SPAN_DAYS * DAY_MS) {
    throw new MacError(`The range may span at most ${CALENDAR_MAX_SPAN_DAYS} days.`);
  }
  return { from: start.toISOString(), to: end.toISOString() };
}

/**
 * Tools for the user's own apps: Shortcuts, Calendar, Reminders, Notes, Contacts, the browser and speech.
 * Reads are capped and return only the listed fields. Writes create one item in the user's own data or
 * make the Mac speak (reversible, scoped); nothing here sends a message or an email to another person.
 * Running a Shortcut executes user-defined automation that can do anything on the machine, so it is an
 * admin tool behind MACOS_ALLOW_EXEC with a per-call human confirmation, like `run_command`.
 * Calendar, Reminders, Notes, Contacts and the browsers need the host app's Automation permission.
 */
export const appTools: ToolDef[] = [
  {
    name: "list_shortcuts",
    capability: "read",
    config: {
      title: "List Shortcuts",
      description: "List the names of the user's Shortcuts (one per shortcut), optionally filtered by a substring.",
      inputSchema: {
        filter: z.string().max(100).optional().describe("Only names containing this text (case-insensitive)."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "list_shortcuts", capability: "read" });
      const shortcuts = await listShortcuts(client, args.filter as string | undefined);
      return jsonResult({ count: shortcuts.length, shortcuts });
    },
  },
  {
    name: "list_calendar_events",
    capability: "read",
    config: {
      title: "List calendar events",
      description:
        "List Calendar events starting in a date range (default: now to 7 days ahead; at most 62 days). " +
        "Returns title, start, end, allDay, calendar and location only. Needs Automation permission for Calendar. " +
        "Recurring events are matched by their first occurrence.",
      inputSchema: {
        from: isoDate.optional().describe("Range start, ISO 8601 with offset (default: now)."),
        to: isoDate.optional().describe("Range end, ISO 8601 with offset (default: from + 7 days)."),
        calendar: z.string().min(1).max(200).optional().describe("Only this calendar (exact name)."),
        limit: z.number().int().min(1).max(200).default(50).describe("Maximum events to return."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "list_calendar_events", capability: "read" });
      const range = resolveRange(args.from as string | undefined, args.to as string | undefined);
      const events = await listCalendarEvents(client, {
        ...range,
        calendar: args.calendar as string | undefined,
        limit: (args.limit as number | undefined) ?? 50,
      });
      return jsonResult({ ...range, count: events.length, events });
    },
  },
  {
    name: "list_reminders",
    capability: "read",
    config: {
      title: "List reminders",
      description:
        "List Reminders (incomplete ones unless includeCompleted): name, due date, list and completed flag only. " +
        "Needs Automation permission for Reminders.",
      inputSchema: {
        list: z.string().min(1).max(200).optional().describe("Only this list (exact name)."),
        includeCompleted: z.boolean().default(false).describe("Also return completed reminders."),
        limit: z.number().int().min(1).max(200).default(50).describe("Maximum reminders to return."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "list_reminders", capability: "read" });
      const reminders = await listReminders(client, {
        list: args.list as string | undefined,
        includeCompleted: (args.includeCompleted as boolean | undefined) ?? false,
        limit: (args.limit as number | undefined) ?? 50,
      });
      return jsonResult({ count: reminders.length, reminders });
    },
  },
  {
    name: "search_notes",
    capability: "read",
    config: {
      title: "Search notes",
      description:
        "Find Notes whose title or text contains a query. Returns name, folder, modification date and a snippet of at most " +
        `300 characters; with full=true the body, capped at ${NOTE_FULL_MAX_CHARS} characters per note. Needs Automation permission for Notes.`,
      inputSchema: {
        query: z.string().min(1).max(200).describe("Text to look for in the title or body."),
        limit: z.number().int().min(1).max(20).default(10).describe("Maximum notes to return."),
        full: z.boolean().default(false).describe("Return the (capped) note body instead of a short snippet."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "search_notes", capability: "read" });
      const notes = await searchNotes(client, {
        query: args.query as string,
        limit: (args.limit as number | undefined) ?? 10,
        full: (args.full as boolean | undefined) ?? false,
      });
      return jsonResult({ count: notes.length, notes });
    },
  },
  {
    name: "search_contacts",
    capability: "read",
    config: {
      title: "Search contacts",
      description:
        `Find people in Contacts whose name contains a query (at most ${CONTACTS_MAX}). Returns name, organisation, ` +
        "phone numbers and email addresses only. Needs Automation permission for Contacts.",
      inputSchema: {
        query: z.string().min(1).max(100).describe("Text the contact's name contains."),
        limit: z.number().int().min(1).max(CONTACTS_MAX).default(10).describe("Maximum contacts to return."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "search_contacts", capability: "read" });
      const contacts = await searchContacts(client, {
        query: args.query as string,
        limit: (args.limit as number | undefined) ?? 10,
      });
      return jsonResult({ count: contacts.length, contacts });
    },
  },
  {
    name: "get_browser_tab",
    capability: "read",
    config: {
      title: "Get the active browser tab",
      description:
        "Title and URL of the active tab in the front window of Safari or Google Chrome. Does not launch the browser: " +
        "with no `browser`, uses whichever is running (Safari first). Needs Automation permission for the browser.",
      inputSchema: {
        browser: browserEnum.optional().describe("Which browser (default: the running one, Safari first)."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "get_browser_tab", capability: "read" });
      let browser = args.browser as Browser | undefined;
      if (!browser) {
        const running = await runningBrowsers(client, ["safari", "chrome"]);
        if (running.length === 0) return textResult("Neither Safari nor Google Chrome is running.");
        browser = running[0];
      }
      const tab = await getBrowserTab(client, browser);
      if (tab === "not_running") return textResult(`${browser} is not running.`);
      if (tab === "no_window") return textResult(`${browser} has no open window.`);
      return jsonResult(tab);
    },
  },
  {
    name: "create_calendar_event",
    capability: "write",
    config: {
      title: "Create a calendar event",
      description:
        "Add one event to Calendar (the first writable calendar unless `calendar` is given). Invites nobody. Returns the " +
        "calendar used and the event uid. Needs Automation permission for Calendar.",
      inputSchema: {
        title: z.string().min(1).max(300).describe("Event title."),
        start: isoDate.describe("Start, ISO 8601 with offset."),
        end: isoDate.optional().describe("End, ISO 8601 with offset (default: 1 hour after start, or the end of the day when allDay)."),
        allDay: z.boolean().default(false).describe("All-day event."),
        calendar: z.string().min(1).max(200).optional().describe("Calendar name (default: first writable calendar)."),
        location: z.string().max(300).optional().describe("Location."),
        notes: z.string().max(5000).optional().describe("Event notes."),
      },
    },
    handler: async (args, { client, policy }) => {
      const title = args.title as string;
      const allDay = (args.allDay as boolean | undefined) ?? false;
      const startDate = new Date(args.start as string);
      if (Number.isNaN(startDate.getTime())) throw new MacError("`start` must be an ISO 8601 date.");
      const endDate = args.end
        ? new Date(args.end as string)
        : new Date(startDate.getTime() + (allDay ? DAY_MS - 1000 : 3_600_000));
      if (Number.isNaN(endDate.getTime()) || endDate <= startDate) throw new MacError("`end` must be after `start`.");
      const { dryRun } = policy.guard({ tool: "create_calendar_event", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would create calendar event "${title}" at ${startDate.toISOString()}.`);
      const made = await createCalendarEvent(client, {
        title,
        start: startDate.toISOString(),
        end: endDate.toISOString(),
        allDay,
        calendar: args.calendar as string | undefined,
        location: args.location as string | undefined,
        notes: args.notes as string | undefined,
      });
      return jsonResult({ created: true, ...made });
    },
  },
  {
    name: "create_reminder",
    capability: "write",
    config: {
      title: "Create a reminder",
      description: "Add one reminder to Reminders (default list unless `list` is given). Needs Automation permission for Reminders.",
      inputSchema: {
        name: z.string().min(1).max(300).describe("Reminder text."),
        due: isoDate.optional().describe("Due date, ISO 8601 with offset."),
        list: z.string().min(1).max(200).optional().describe("List name (default: the default list)."),
        notes: z.string().max(5000).optional().describe("Reminder notes."),
      },
    },
    handler: async (args, { client, policy }) => {
      const name = args.name as string;
      const { dryRun } = policy.guard({ tool: "create_reminder", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would create reminder "${name}".`);
      const made = await createReminder(client, {
        name,
        due: args.due ? new Date(args.due as string).toISOString() : undefined,
        list: args.list as string | undefined,
        notes: args.notes as string | undefined,
      });
      return jsonResult({ created: true, ...made });
    },
  },
  {
    name: "complete_reminder",
    capability: "write",
    config: {
      title: "Complete a reminder",
      description:
        "Mark one incomplete reminder as completed, matched by exact name (optionally within one list). When several match, " +
        "nothing is changed and the candidates are returned. Needs Automation permission for Reminders.",
      inputSchema: {
        name: z.string().min(1).max(300).describe("Exact reminder name."),
        list: z.string().min(1).max(200).optional().describe("Restrict to this list (exact name)."),
      },
    },
    handler: async (args, { client, policy }) => {
      const name = args.name as string;
      const { dryRun } = policy.guard({ tool: "complete_reminder", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would mark reminder "${name}" as completed.`);
      const r = await completeReminder(client, { name, list: args.list as string | undefined });
      if (r.status === "not_found") throw new MacError(`No incomplete reminder named "${name}".`);
      if (r.status === "ambiguous") {
        throw new MacError(
          `${r.candidates.length} reminders are named "${name}"; pass \`list\` to pick one. Candidates: ` +
            r.candidates.map((c) => `${c.list}${c.due ? ` (due ${c.due})` : ""}`).join("; "),
        );
      }
      return jsonResult({ completed: true, name: r.name, list: r.list });
    },
  },
  {
    name: "create_note",
    capability: "write",
    config: {
      title: "Create a note",
      description:
        "Create one note in Notes from a title and plain-text body (escaped, never treated as markup), in the default " +
        "folder unless `folder` is given. Needs Automation permission for Notes.",
      inputSchema: {
        title: z.string().min(1).max(300).describe("Note title."),
        body: z.string().max(50_000).default("").describe("Plain-text body."),
        folder: z.string().min(1).max(200).optional().describe("Folder name (default: the default folder)."),
      },
    },
    handler: async (args, { client, policy }) => {
      const title = args.title as string;
      const { dryRun } = policy.guard({ tool: "create_note", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would create note "${title}".`);
      const made = await createNote(client, {
        title,
        body: (args.body as string | undefined) ?? "",
        folder: args.folder as string | undefined,
      });
      return jsonResult({ created: true, ...made });
    },
  },
  {
    name: "open_url_in_browser",
    capability: "write",
    config: {
      title: "Open a URL in a chosen browser",
      description:
        "Open an http(s) URL in Safari or Google Chrome specifically (a new tab), unlike `open`, which uses the default " +
        "handler. Only web URLs are accepted.",
      inputSchema: {
        url: z
          .string()
          .url()
          .max(2048)
          .refine((u) => /^https?:\/\//i.test(u), "Only http(s) URLs are allowed.")
          .describe("The http(s) URL to open."),
        browser: browserEnum.default("safari").describe("Browser to use."),
      },
    },
    handler: async (args, { client, policy }) => {
      const url = args.url as string;
      const browser = (args.browser as Browser | undefined) ?? "safari";
      if (!/^https?:\/\//i.test(url)) throw new MacError("Only http(s) URLs are allowed.");
      const { dryRun } = policy.guard({ tool: "open_url_in_browser", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would open ${url} in ${browser}.`);
      await openUrlInBrowser(client, url, browser);
      return jsonResult({ opened: true, url, browser });
    },
  },
  {
    name: "say",
    capability: "write",
    config: {
      title: "Speak text aloud",
      description: `Speak text through the Mac's speakers with the built-in \`say\` (at most ${SAY_MAX_CHARS} characters).`,
      inputSchema: {
        text: z.string().min(1).max(SAY_MAX_CHARS).describe("Text to speak."),
        voice: z.string().regex(SAY_VOICE_PATTERN).optional().describe("Installed voice name, e.g. Samantha."),
        rate: z.number().int().min(80).max(400).optional().describe("Words per minute (80-400)."),
      },
    },
    handler: async (args, { client, policy }) => {
      const text = args.text as string;
      const voice = args.voice as string | undefined;
      if (voice !== undefined && !SAY_VOICE_PATTERN.test(voice)) throw new MacError("Invalid voice name.");
      const { dryRun } = policy.guard({ tool: "say", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would speak ${text.length} characters.`);
      await speak(client, text, voice, args.rate as number | undefined);
      return jsonResult({ spoken: true, characters: text.length });
    },
  },
  {
    name: "run_shortcut",
    capability: "admin",
    destructive: true,
    config: {
      title: "Run a Shortcut",
      description:
        "Run a Shortcut by name, optionally with text input, and return its output. A Shortcut is user-defined automation " +
        "that can do anything on this Mac, so this needs admin mode AND MACOS_ALLOW_EXEC=true and asks the human to confirm each call.",
      inputSchema: {
        name: z.string().min(1).max(200).describe("Shortcut name, as shown by list_shortcuts."),
        input: z.string().max(100_000).optional().describe("Text passed to the Shortcut as its input."),
      },
    },
    handler: async (args, { client, policy, confirm }) => {
      const name = args.name as string;
      const input = args.input as string | undefined;
      // A leading dash would be read by `shortcuts` as an option rather than a name.
      if (name.startsWith("-")) throw new MacError("A shortcut name cannot start with '-'.");
      const { dryRun } = policy.guard({
        tool: "run_shortcut",
        capability: "admin",
        command: "shortcuts",
        requiresExec: true,
        destructive: true,
      });
      if (dryRun) return textResult(`[dry-run] Would run shortcut "${name}"${input !== undefined ? " with input" : ""}.`);
      const ok = await confirm.confirm({
        action: "run shortcut",
        target: name,
        details: { input: input !== undefined ? `yes (${input.length} characters)` : "no" },
      });
      if (!ok.approved) return textResult(`Shortcut cancelled — ${ok.reason}.`);
      const r = await runShortcut(client, name, input);
      return jsonResult({ code: r.code, timedOut: r.timedOut, output: r.output, stderr: r.stderr });
    },
  },
];
