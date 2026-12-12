import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MacClient, type ExecResult } from "../src/mac/client.js";
import {
  NOTE_CREATE_SOURCE,
  completeReminder,
  createNote,
  getBrowserTab,
  listCalendarEvents,
  listShortcuts,
  openUrlInBrowser,
  parseScriptJson,
  parseShortcutList,
  runShortcut,
  speak,
} from "../src/mac/apps.js";
import type { Confirmer } from "../src/elicit.js";
import type { GuardClient } from "../src/guard.js";
import { PolicyError, SecurityPolicy, type SecurityConfig } from "../src/security.js";
import { appTools } from "../src/tools/apps.js";
import { annotationsFor } from "../src/tools/annotations.js";
import type { ToolContext, ToolDef } from "../src/tools/types.js";

const limits = { maxFileBytes: 1_000, maxOutputBytes: 100_000, commandTimeoutMs: 1_000 };

type Call = { command: string; args: string[]; timeoutMs?: number };

class FakeClient extends MacClient {
  calls: Call[] = [];
  constructor(private readonly reply: (call: Call) => Partial<ExecResult> = () => ({})) {
    super(limits);
  }
  override run(command: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
    const call = { command, args, timeoutMs: opts.timeoutMs };
    this.calls.push(call);
    return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...this.reply(call) });
  }
}

/** The JSON argv element of the one osascript call. */
const jxaParams = (c: Call) => JSON.parse(c.args[c.args.length - 1]);
const jxaSource = (c: Call) => c.args[3];

function makePolicy(overrides: Partial<SecurityConfig> = {}): SecurityPolicy {
  return new SecurityPolicy({
    mode: "admin",
    pathAllowlist: [],
    protectedPaths: [],
    allowExec: true,
    commandAllowlist: [],
    allowDelete: false,
    allowInput: false,
    dryRun: false,
    auditLog: false,
    requireHumanApproval: false,
    ...overrides,
  });
}

function ctx(client: MacClient, policy = makePolicy(), approve = true): ToolContext {
  const confirm = {
    confirm: async () => (approve ? { approved: true } : { approved: false, reason: "declined" }),
  } as unknown as Confirmer;
  return { client, policy, confirm, guard: {} as GuardClient };
}

const tool = (name: string): ToolDef => {
  const t = appTools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0].text ?? "";

describe("parsers", () => {
  it("parses shortcut names, one per line, with an optional filter", () => {
    const out = "Morning Routine\nResize Image\n\nSend Report\n";
    expect(parseShortcutList(out)).toEqual(["Morning Routine", "Resize Image", "Send Report"]);
    expect(parseShortcutList(out, "image")).toEqual(["Resize Image"]);
  });

  it("reports cut-off script output instead of throwing a SyntaxError", () => {
    expect(() => parseScriptJson('[{"title":"x"', "Calendar")).toThrow(/could not be read/);
    expect(parseScriptJson<number[]>("[1,2]", "Calendar")).toEqual([1, 2]);
  });
});

describe("system calls", () => {
  it("lists shortcuts through `shortcuts list`", async () => {
    const c = new FakeClient(() => ({ stdout: "A\nB\n" }));
    expect(await listShortcuts(c, "b")).toEqual(["B"]);
    expect(c.calls[0]).toMatchObject({ command: "shortcuts", args: ["list"] });
  });

  it("passes calendar values as JSON argv, never inside the script, with a long timeout", async () => {
    const evil = '"; doEvil(); "';
    const c = new FakeClient(() => ({ stdout: "[]" }));
    await listCalendarEvents(c, { from: "2030-01-01T00:00:00.000Z", to: "2030-01-08T00:00:00.000Z", calendar: evil, limit: 5 });
    const call = c.calls[0];
    expect(call.command).toBe("osascript");
    expect(jxaSource(call)).not.toContain("doEvil");
    expect(jxaParams(call).calendar).toBe(evil);
    expect(jxaSource(call)).toContain("_greaterThan");
    expect(call.timeoutMs).toBeGreaterThanOrEqual(60_000);
  });

  it("escapes note HTML inside the fixed script and sends the raw text as argv", async () => {
    const body = "<script>alert(1)</script> & more";
    const c = new FakeClient(() => ({ stdout: '{"name":"t","folder":null}' }));
    await createNote(c, { title: "t", body });
    expect(jxaSource(c.calls[0])).toBe(NOTE_CREATE_SOURCE);
    expect(jxaSource(c.calls[0])).not.toContain("alert");
    expect(jxaSource(c.calls[0])).toContain("&lt;");
    expect(jxaParams(c.calls[0]).body).toBe(body);
  });

  it("returns the ambiguity from complete_reminder untouched", async () => {
    const reply = { status: "ambiguous", candidates: [{ name: "Pay", list: "A", due: null }, { name: "Pay", list: "B", due: null }] };
    const c = new FakeClient(() => ({ stdout: JSON.stringify(reply) }));
    expect(await completeReminder(c, { name: "Pay" })).toEqual(reply);
  });

  it("does not touch a browser that is not running", async () => {
    const c = new FakeClient(() => ({ stdout: '{"running":false}' }));
    expect(await getBrowserTab(c, "safari")).toBe("not_running");
    expect(jxaSource(c.calls[0])).toContain("running()");
    expect(jxaSource(c.calls[0]).indexOf("running()")).toBeLessThan(jxaSource(c.calls[0]).indexOf("windows"));
  });

  it("opens the URL in the chosen browser as one argv element", async () => {
    const c = new FakeClient();
    await openUrlInBrowser(c, "https://example.com/?a=1&b=2", "chrome");
    expect(c.calls[0]).toMatchObject({ command: "open", args: ["-a", "Google Chrome", "https://example.com/?a=1&b=2"] });
  });

  it("speaks with the text after `--` as a single argv element", async () => {
    const c = new FakeClient();
    await speak(c, "-v evil; rm -rf /", "Samantha", 200);
    expect(c.calls[0]).toMatchObject({
      command: "/usr/bin/say",
      args: ["-v", "Samantha", "-r", "200", "--", "-v evil; rm -rf /"],
    });
    expect(c.calls[0].timeoutMs).toBeLessThanOrEqual(120_000);
  });

  it("runs a shortcut with an input file, reads the output file and removes the temp files", async () => {
    let inputPath = "";
    let inputText = "";
    const c = new FakeClient((call) => {
      inputPath = call.args[call.args.indexOf("--input-path") + 1];
      inputText = readFileSync(inputPath, "utf8");
      const outPath = call.args[call.args.indexOf("--output-path") + 1];
      writeFileSync(outPath, "done");
      return {};
    });
    const r = await runShortcut(c, "My Shortcut", "hello");
    expect(c.calls[0].args.slice(0, 2)).toEqual(["run", "My Shortcut"]);
    expect(inputText).toBe("hello");
    expect(r.output).toBe("done");
    expect(() => readFileSync(inputPath)).toThrow();
  });
});

describe("tool definitions", () => {
  it("declares the intended capabilities", () => {
    const caps = Object.fromEntries(appTools.map((t) => [t.name, t.capability]));
    expect(caps).toEqual({
      list_shortcuts: "read",
      list_calendar_events: "read",
      list_reminders: "read",
      search_notes: "read",
      search_contacts: "read",
      get_browser_tab: "read",
      create_calendar_event: "write",
      create_reminder: "write",
      complete_reminder: "write",
      create_note: "write",
      open_url_in_browser: "write",
      say: "write",
      run_shortcut: "admin",
    });
  });

  it("marks run_shortcut destructive and leaves the write tools non-destructive", () => {
    expect(annotationsFor(tool("run_shortcut")).destructiveHint).toBe(true);
    for (const t of appTools.filter((x) => x.capability === "write")) {
      expect(annotationsFor(t).destructiveHint, t.name).toBe(false);
    }
  });

  it("refuses write and admin tools in a lower mode", async () => {
    const readOnly = makePolicy({ mode: "read-only" });
    await expect(tool("say").handler({ text: "hi" }, ctx(new FakeClient(), readOnly))).rejects.toThrow(PolicyError);
    await expect(
      tool("run_shortcut").handler({ name: "X" }, ctx(new FakeClient(), makePolicy({ mode: "read-write" }))),
    ).rejects.toThrow(PolicyError);
  });

  it("refuses run_shortcut without MACOS_ALLOW_EXEC", async () => {
    const c = new FakeClient();
    await expect(tool("run_shortcut").handler({ name: "X" }, ctx(c, makePolicy({ allowExec: false })))).rejects.toThrow(PolicyError);
    expect(c.calls).toEqual([]);
  });

  it("honours dry-run on every write and admin tool", async () => {
    const args: Record<string, Record<string, unknown>> = {
      create_calendar_event: { title: "T", start: "2030-01-01T10:00:00Z" },
      create_reminder: { name: "R" },
      complete_reminder: { name: "R" },
      create_note: { title: "N", body: "b" },
      open_url_in_browser: { url: "https://example.com" },
      say: { text: "hi" },
      run_shortcut: { name: "S", input: "x" },
    };
    for (const [name, a] of Object.entries(args)) {
      const c = new FakeClient();
      const r = await tool(name).handler(a, ctx(c, makePolicy({ dryRun: true })));
      expect(text(r), name).toMatch(/^\[dry-run\]/);
      expect(c.calls, name).toEqual([]);
    }
  });

  it("does not run a shortcut the human declined", async () => {
    const c = new FakeClient();
    const r = await tool("run_shortcut").handler({ name: "S" }, ctx(c, makePolicy(), false));
    expect(text(r)).toContain("cancelled — declined");
    expect(c.calls).toEqual([]);
  });

  it("rejects a shortcut name that would read as an option", async () => {
    await expect(tool("run_shortcut").handler({ name: "--help" }, ctx(new FakeClient()))).rejects.toThrow(/cannot start/);
  });

  it("validates dates, ranges and urls", async () => {
    const list = tool("list_calendar_events");
    expect(list.config.inputSchema.from.safeParse("tomorrow").success).toBe(false);
    expect(list.config.inputSchema.from.safeParse("2030-01-01T00:00:00+01:00").success).toBe(true);
    await expect(
      list.handler({ from: "2030-01-01T00:00:00Z", to: "2030-06-01T00:00:00Z" }, ctx(new FakeClient())),
    ).rejects.toThrow(/at most 62 days/);
    await expect(
      list.handler({ from: "2030-01-02T00:00:00Z", to: "2030-01-01T00:00:00Z" }, ctx(new FakeClient())),
    ).rejects.toThrow(/after/);
    const url = tool("open_url_in_browser").config.inputSchema.url;
    expect(url.safeParse("file:///etc/passwd").success).toBe(false);
    expect(url.safeParse("https://example.com").success).toBe(true);
    const say = tool("say").config.inputSchema;
    expect(say.voice.safeParse("Samantha").success).toBe(true);
    expect(say.voice.safeParse("x; rm").success).toBe(false);
    expect(say.rate.safeParse(79).success).toBe(false);
    expect(say.text.safeParse("a".repeat(2001)).success).toBe(false);
  });

  it("turns ambiguous and missing reminders into errors that list the candidates", async () => {
    const amb = new FakeClient(() => ({
      stdout: JSON.stringify({ status: "ambiguous", candidates: [{ name: "Pay", list: "Home", due: null }, { name: "Pay", list: "Work", due: null }] }),
    }));
    await expect(tool("complete_reminder").handler({ name: "Pay" }, ctx(amb))).rejects.toThrow(/Home; Work/);
    const none = new FakeClient(() => ({ stdout: '{"status":"not_found"}' }));
    await expect(tool("complete_reminder").handler({ name: "Pay" }, ctx(none))).rejects.toThrow(/No incomplete reminder/);
  });

  it("reads the first running browser when none is given, and never reads a stopped one", async () => {
    const none = new FakeClient(() => ({ stdout: "[false,false]" }));
    expect(text(await tool("get_browser_tab").handler({}, ctx(none)))).toMatch(/Neither/);
    expect(none.calls).toHaveLength(1);
    const chrome = new FakeClient((call) =>
      jxaSource(call).includes("p.apps") ? { stdout: "[false,true]" } : { stdout: '{"running":true,"tab":{"title":"T","url":"https://e.com"}}' },
    );
    const r = await tool("get_browser_tab").handler({}, ctx(chrome));
    expect(JSON.parse(text(r))).toEqual({ browser: "chrome", title: "T", url: "https://e.com" });
  });
});
