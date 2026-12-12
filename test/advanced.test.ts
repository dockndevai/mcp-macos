import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MacClient, MacError, type ExecResult } from "../src/mac/client.js";
import {
  buildLogPredicate,
  checkPermissions,
  formatDefaultsValue,
  launchctlArgs,
  listLaunchPlists,
  parseDefaultsDomains,
  parseLaunchctlList,
  parseLogLines,
  parseLoginItems,
  parseReadType,
  queryLogs,
  readDefaults,
  writeDefaults,
} from "../src/mac/advanced.js";
import type { Confirmer } from "../src/elicit.js";
import { PolicyError, SecurityPolicy, type SecurityConfig } from "../src/security.js";
import { advancedTools } from "../src/tools/advanced.js";
import type { ToolContext } from "../src/tools/types.js";

const limits = { maxFileBytes: 1_000, maxOutputBytes: 1_000, commandTimeoutMs: 1_000 };

/** A MacClient whose process runner is replaced, so no real program is started. */
class FakeClient extends MacClient {
  calls: Array<{ command: string; args: string[] }> = [];
  constructor(private readonly reply: (command: string, args: string[]) => Partial<ExecResult> = () => ({})) {
    super(limits);
  }
  override run(command: string, args: string[]): Promise<ExecResult> {
    this.calls.push({ command, args });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...this.reply(command, args) });
  }
}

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

function makeCtx(client: MacClient, policy: SecurityPolicy, approved = true) {
  const requests: unknown[] = [];
  const confirm = {
    available: () => true,
    confirm: async (req: unknown) => {
      requests.push(req);
      return approved ? { approved: true } : { approved: false, reason: "declined" };
    },
    forCall: () => confirm,
  } as unknown as Confirmer;
  const ctx = { client, policy, confirm, guard: {} } as unknown as ToolContext;
  return { ctx, requests };
}

const tool = (name: string) => {
  const t = advancedTools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

describe("parsers", () => {
  it("parses launchctl list rows and skips the header", () => {
    const text = [
      "PID\tStatus\tLabel",
      "412\t0\tcom.example.helper",
      "-\t0\tcom.example.idle",
      "-\t-9\tcom.example.crashed",
      "",
    ].join("\n");
    expect(parseLaunchctlList(text)).toEqual([
      { label: "com.example.helper", pid: 412, lastExitStatus: 0 },
      { label: "com.example.idle", pid: null, lastExitStatus: 0 },
      { label: "com.example.crashed", pid: null, lastExitStatus: -9 },
    ]);
  });

  it("splits and sorts the defaults domains line", () => {
    expect(parseDefaultsDomains("com.example.zeta, com.example.alpha, NSGlobalDomain\n")).toEqual([
      "com.example.alpha",
      "com.example.zeta",
      "NSGlobalDomain",
    ]);
  });

  it("reads the type from defaults read-type", () => {
    expect(parseReadType("Type is boolean\n")).toBe("boolean");
    expect(parseReadType("garbage")).toBeUndefined();
  });

  it("drops the log banner lines", () => {
    const text = [
      "Filtering the log data using \"process == \"x\"\"",
      "Timestamp               Ty Process[PID:TID]",
      "2025-01-01 10:00:00.100 Df x[10:20] hello",
      "",
      "2025-01-01 10:00:01.200 E  x[10:20] boom",
    ].join("\n");
    expect(parseLogLines(text)).toEqual([
      "2025-01-01 10:00:00.100 Df x[10:20] hello",
      "2025-01-01 10:00:01.200 E  x[10:20] boom",
    ]);
  });

  it("parses login items and rejects non-JSON", () => {
    expect(parseLoginItems('[{"name":"Helper","path":"/Applications/Helper.app","hidden":true},{"name":"B"}]')).toEqual([
      { name: "Helper", path: "/Applications/Helper.app", hidden: true },
      { name: "B", path: "", hidden: false },
    ]);
    expect(() => parseLoginItems("nope")).toThrow(MacError);
  });
});

describe("checkPermissions", () => {
  const jxa = (ax: string, sr: string) =>
    new FakeClient((cmd, args) => {
      if (cmd === "osascript") return { stdout: args.join(" ").includes("AXIsProcessTrusted") ? ax : sr };
      return { stdout: "/usr/local/bin/cliclick\n" };
    });

  it("reports granted/denied from the JXA probes and runs them as pure scripts", async () => {
    const c = jxa("true\n", "false\n");
    const r = await checkPermissions(c, { tccPath: "/nonexistent/TCC.db" });
    const by = Object.fromEntries(r.permissions.map((p) => [p.permission, p.status]));
    expect(by["Accessibility"]).toBe("granted");
    expect(by["Screen Recording"]).toBe("denied");
    expect(by["Full Disk Access"]).toBe("unknown"); // file missing: cannot tell
    expect(by["Automation (System Events)"]).toBe("unknown");
    expect(r.helpers).toEqual([{ name: "cliclick", installed: true, affects: ["click", "move_mouse"], install: "brew install cliclick" }]);
    const scripts = c.calls.filter((x) => x.command === "osascript").map((x) => x.args[3]);
    expect(scripts.join("\n")).not.toMatch(/Application\(|tell application/);
  });

  it("treats a probe that cannot run as unknown, not denied", async () => {
    const c = new FakeClient((cmd) => (cmd === "osascript" ? { code: 1, stderr: "boom" } : { code: 1 }));
    const r = await checkPermissions(c, { tccPath: "/nonexistent/TCC.db" });
    expect(r.permissions.find((p) => p.permission === "Accessibility")?.status).toBe("unknown");
    expect(r.helpers[0].installed).toBe(false);
  });

  it("reports Full Disk Access granted when the TCC file is readable, without reading it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-macos-tcc-"));
    try {
      const f = path.join(dir, "TCC.db");
      await writeFile(f, "x");
      const r = await checkPermissions(jxa("true", "true"), { tccPath: f });
      expect(r.permissions.find((p) => p.permission === "Full Disk Access")?.status).toBe("granted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("defaults", () => {
  it("passes domain and key as argv and reports the type", async () => {
    const c = new FakeClient((_cmd, args) => ({ stdout: args[0] === "read-type" ? "Type is boolean\n" : "1\n" }));
    const r = await readDefaults(c, "com.example.app", "Enabled");
    expect(r).toEqual({ domain: "com.example.app", key: "Enabled", type: "boolean", value: "1", truncated: false });
    expect(c.calls).toEqual([
      { command: "defaults", args: ["read", "com.example.app", "Enabled"] },
      { command: "defaults", args: ["read-type", "com.example.app", "Enabled"] },
    ]);
  });

  it("accepts the global domain spellings", async () => {
    const c = new FakeClient(() => ({ stdout: "x" }));
    await readDefaults(c, "-g");
    await readDefaults(c, "NSGlobalDomain");
    expect(c.calls.map((x) => x.args)).toEqual([["read", "-g"], ["read", "NSGlobalDomain"]]);
  });

  it.each(["/Library/Preferences/x", "~/x", "../x", "-app", "a b", "a;b", "", "x".repeat(201)])(
    "refuses the domain %j without running anything",
    async (domain) => {
      const c = new FakeClient();
      await expect(readDefaults(c, domain)).rejects.toThrow(MacError);
      expect(c.calls).toEqual([]);
    },
  );

  it.each(["-foo", "a/b", "a;b", "$(x)", "", "a\nb"])("refuses the key %j", async (key) => {
    const c = new FakeClient();
    await expect(readDefaults(c, "com.example.app", key)).rejects.toThrow(MacError);
    expect(c.calls).toEqual([]);
  });

  it("caps a huge domain dump", async () => {
    const c = new FakeClient(() => ({ stdout: "a".repeat(30_000) }));
    const r = await readDefaults(c, "com.example.app");
    expect(r.value).toHaveLength(20_000);
    expect(r.truncated).toBe(true);
  });

  it("validates values per type", () => {
    expect(formatDefaultsValue("bool", "TRUE")).toBe("true");
    expect(formatDefaultsValue("bool", false)).toBe("false");
    expect(formatDefaultsValue("int", 42)).toBe("42");
    expect(formatDefaultsValue("int", "-7")).toBe("-7");
    expect(formatDefaultsValue("float", "0.5")).toBe("0.5");
    expect(formatDefaultsValue("string", "-looks like an option")).toBe("-looks like an option");
    for (const [type, v] of [["bool", "maybe"], ["int", "1.5"], ["int", ""], ["float", "NaN"], ["float", "Infinity"], ["string", "a\0b"]] as const) {
      expect(() => formatDefaultsValue(type, v), `${type} ${v}`).toThrow(MacError);
    }
  });

  it("writes with an explicit type flag and the value as its own argv element", async () => {
    const c = new FakeClient();
    await writeDefaults(c, "com.example.app", "Title", "string", '"; rm -rf ~ #');
    expect(c.calls).toEqual([
      { command: "defaults", args: ["write", "com.example.app", "Title", "-string", '"; rm -rf ~ #'] },
    ]);
  });
});

describe("launchd", () => {
  it("builds fixed launchctl argv in the caller's gui domain", () => {
    expect(launchctlArgs("start", 501, "com.example.job")).toEqual(["kickstart", "gui/501/com.example.job"]);
    expect(launchctlArgs("stop", 501, "com.example.job")).toEqual(["kill", "SIGTERM", "gui/501/com.example.job"]);
    expect(launchctlArgs("enable", 501, "com.example.job")).toEqual(["enable", "gui/501/com.example.job"]);
    expect(launchctlArgs("disable", 501, "com.example.job")).toEqual(["disable", "gui/501/com.example.job"]);
  });

  it.each(["system/com.apple.x", "a/b", "-x", "a b", "", "a;b"])("refuses the label %j", (label) => {
    expect(() => launchctlArgs("start", 501, label)).toThrow(MacError);
  });

  it("lists plist file names without opening them", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-macos-launch-"));
    try {
      const agents = path.join(dir, "LaunchAgents");
      await mkdir(agents);
      await writeFile(path.join(agents, "com.example.b.plist"), "secret");
      await writeFile(path.join(agents, "com.example.a.plist"), "secret");
      await writeFile(path.join(agents, "notes.txt"), "");
      const out = await listLaunchPlists([
        { scope: "user-agent", directory: agents },
        { scope: "system-daemon", directory: path.join(dir, "missing") },
      ]);
      expect(out).toEqual([
        { scope: "user-agent", directory: agents, label: "com.example.a" },
        { scope: "user-agent", directory: agents, label: "com.example.b" },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("query_logs", () => {
  it("builds the predicate from validated text only", () => {
    expect(buildLogPredicate({ process: "Finder", contains: "open file" })).toBe(
      'process == "Finder" AND eventMessage CONTAINS[c] "open file"',
    );
    expect(() => buildLogPredicate({})).toThrow(MacError);
    for (const bad of ['x" OR 1==1 OR "', "a\\b", "a*b", "a'b", "a\nb", ""]) {
      expect(() => buildLogPredicate({ process: bad }), bad).toThrow(MacError);
      expect(() => buildLogPredicate({ contains: bad }), bad).toThrow(MacError);
    }
  });

  it("runs log show with the predicate as one argv element and keeps the newest lines", async () => {
    const lines = Array.from({ length: 5 }, (_, i) => `2025-01-01 10:00:0${i}.000 Df x[1:2] line ${i}`);
    const c = new FakeClient(() => ({ stdout: ["Timestamp  Ty", ...lines].join("\n") }));
    const r = await queryLogs(c, { minutes: 5, process: "x", limit: 2 });
    expect(c.calls).toEqual([
      { command: "log", args: ["show", "--style", "compact", "--last", "5m", "--predicate", 'process == "x"'] },
    ]);
    expect(r.lines).toEqual(lines.slice(3));
    expect(r.truncated).toBe(true);
  });

  it("reports a failing log command", async () => {
    const c = new FakeClient(() => ({ code: 1, stderr: "log: nope" }));
    await expect(queryLogs(c, { minutes: 1, contains: "x", limit: 10 })).rejects.toThrow("log show failed: log: nope");
  });
});

describe("tool declarations", () => {
  it("declares read for introspection and admin + destructive for the changes", () => {
    const caps = Object.fromEntries(advancedTools.map((t) => [t.name, t.capability]));
    expect(caps).toEqual({
      check_permissions: "read",
      read_defaults: "read",
      list_defaults_domains: "read",
      list_launchd_services: "read",
      list_launch_agents: "read",
      list_login_items: "read",
      query_logs: "read",
      write_defaults: "admin",
      delete_defaults_key: "admin",
      manage_launch_agent: "admin",
    });
    for (const name of ["write_defaults", "delete_defaults_key", "manage_launch_agent"]) {
      expect(tool(name).destructive, name).toBe(true);
    }
  });
});

describe("admin handlers", () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ["write_defaults", { domain: "com.example.app", key: "K", type: "bool", value: true }],
    ["delete_defaults_key", { domain: "com.example.app", key: "K" }],
    ["manage_launch_agent", { label: "com.example.job", action: "start" }],
  ];

  it.each(calls)("%s is refused without MACOS_ALLOW_EXEC", async (name, args) => {
    const c = new FakeClient();
    const { ctx } = makeCtx(c, makePolicy({ allowExec: false }));
    await expect(tool(name).handler(args, ctx)).rejects.toThrow(PolicyError);
    expect(c.calls).toEqual([]);
  });

  it.each(calls)("%s is refused outside admin mode", async (name, args) => {
    const c = new FakeClient();
    const { ctx } = makeCtx(c, makePolicy({ mode: "read-write" }));
    await expect(tool(name).handler(args, ctx)).rejects.toThrow(PolicyError);
  });

  it.each(calls)("%s honours dry-run", async (name, args) => {
    const c = new FakeClient();
    const { ctx, requests } = makeCtx(c, makePolicy({ dryRun: true }));
    const r = await tool(name).handler(args, ctx);
    expect(r.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("[dry-run]") });
    expect(c.calls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it.each(calls)("%s does nothing when the human declines", async (name, args) => {
    const c = new FakeClient();
    const { ctx } = makeCtx(c, makePolicy(), false);
    const r = await tool(name).handler(args, ctx);
    expect(r.content[0]).toMatchObject({ text: expect.stringContaining("cancelled — declined") });
    expect(c.calls.filter((x) => x.args[0] !== "read")).toEqual([]);
  });

  it("write_defaults shows the current and new value, then writes", async () => {
    const c = new FakeClient((_cmd, args) => (args[0] === "read" ? { stdout: "0\n" } : {}));
    const { ctx, requests } = makeCtx(c, makePolicy());
    await tool("write_defaults").handler(calls[0][1], ctx);
    expect(requests[0]).toMatchObject({
      target: "com.example.app K",
      details: { type: "bool", newValue: "true", currentValue: "0" },
    });
    expect(c.calls.at(-1)).toEqual({ command: "defaults", args: ["write", "com.example.app", "K", "-bool", "true"] });
  });

  it("write_defaults shows 'not set' for a missing key", async () => {
    const c = new FakeClient((_cmd, args) => (args[0] === "read" ? { code: 1, stderr: "does not exist" } : {}));
    const { ctx, requests } = makeCtx(c, makePolicy());
    await tool("write_defaults").handler(calls[0][1], ctx);
    expect(requests[0]).toMatchObject({ details: { currentValue: "not set" } });
  });

  it("write_defaults rejects an invalid value before any command", async () => {
    const c = new FakeClient();
    const { ctx } = makeCtx(c, makePolicy());
    await expect(
      tool("write_defaults").handler({ domain: "com.example.app", key: "K", type: "int", value: "abc" }, ctx),
    ).rejects.toThrow(MacError);
    expect(c.calls).toEqual([]);
  });

  it("delete_defaults_key shows the current value, then deletes only that key", async () => {
    const c = new FakeClient((_cmd, args) => (args[0] === "read" ? { stdout: "42\n" } : {}));
    const { ctx, requests } = makeCtx(c, makePolicy());
    await tool("delete_defaults_key").handler(calls[1][1], ctx);
    expect(requests[0]).toMatchObject({ details: { currentValue: "42" } });
    expect(c.calls.at(-1)).toEqual({ command: "defaults", args: ["delete", "com.example.app", "K"] });
  });

  it("delete_defaults_key requires a key in its schema", () => {
    const schema = z.object(tool("delete_defaults_key").config.inputSchema);
    expect(schema.safeParse({ domain: "com.example.app" }).success).toBe(false);
    expect(schema.safeParse({ domain: "com.example.app", key: "K" }).success).toBe(true);
  });

  it("manage_launch_agent runs launchctl in the user's gui domain", async () => {
    const c = new FakeClient();
    const { ctx, requests } = makeCtx(c, makePolicy());
    await tool("manage_launch_agent").handler({ label: "com.example.job", action: "disable" }, ctx);
    expect(requests[0]).toMatchObject({ action: "disable launch agent", target: "com.example.job" });
    expect(c.calls).toEqual([{ command: "launchctl", args: ["disable", `gui/${process.getuid?.()}/com.example.job`] }]);
  });

  it("manage_launch_agent refuses a system-domain label", async () => {
    const c = new FakeClient();
    const { ctx } = makeCtx(c, makePolicy());
    await expect(
      tool("manage_launch_agent").handler({ label: "system/com.example.job", action: "start" }, ctx),
    ).rejects.toThrow(MacError);
    expect(c.calls).toEqual([]);
  });
});

describe("read handlers", () => {
  it("list_launchd_services hides Apple services by default and filters", async () => {
    const c = new FakeClient(() => ({
      stdout: "PID\tStatus\tLabel\n1\t0\tcom.apple.thing\n2\t0\tcom.example.one\n-\t1\tcom.example.two\n",
    }));
    const { ctx } = makeCtx(c, makePolicy({ mode: "read-only" }));
    const r = await tool("list_launchd_services").handler({ filter: "ONE" }, ctx);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({
      total: 1,
      services: [{ label: "com.example.one", pid: 2, lastExitStatus: 0 }],
      truncated: false,
    });
  });

  it("list_defaults_domains filters and limits", async () => {
    const c = new FakeClient(() => ({ stdout: "com.example.a, com.example.b, org.other.c\n" }));
    const { ctx } = makeCtx(c, makePolicy({ mode: "read-only" }));
    const r = await tool("list_defaults_domains").handler({ filter: "example", limit: 1 }, ctx);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({
      total: 2,
      domains: ["com.example.a"],
      truncated: true,
    });
  });

  it("list_launch_agents skips directories outside the path allowlist", async () => {
    const c = new FakeClient();
    const { ctx } = makeCtx(c, makePolicy({ mode: "read-only", pathAllowlist: ["/nonexistent-root"] }));
    const r = await tool("list_launch_agents").handler({}, ctx);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual([]);
  });

  it("list_login_items passes no user input and reads System Events through JXA", async () => {
    const c = new FakeClient(() => ({ stdout: '[{"name":"Helper","path":"/Applications/Helper.app","hidden":false}]' }));
    const { ctx } = makeCtx(c, makePolicy({ mode: "read-only" }));
    const r = await tool("list_login_items").handler({}, ctx);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual([
      { name: "Helper", path: "/Applications/Helper.app", hidden: false },
    ]);
    expect(c.calls[0].command).toBe("osascript");
    expect(c.calls[0].args.slice(0, 2)).toEqual(["-l", "JavaScript"]);
    expect(c.calls[0].args[3]).toContain('Application("System Events")');
  });
});
