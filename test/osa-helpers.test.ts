import { describe, expect, it } from "vitest";
import { MacClient, MacError, type ExecResult } from "../src/mac/client.js";

const limits = { maxFileBytes: 1_000, maxOutputBytes: 1_000, commandTimeoutMs: 1_000 };

/** A MacClient whose process runner is replaced, so no real program is started. */
class FakeClient extends MacClient {
  calls: Array<{ command: string; args: string[] }> = [];
  constructor(private readonly reply: (command: string, args: string[]) => Partial<ExecResult>) {
    super(limits);
  }
  override run(command: string, args: string[]): Promise<ExecResult> {
    this.calls.push({ command, args });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...this.reply(command, args) });
  }
}

describe("jxaArgv", () => {
  it("passes user values as argv after `--`, never inside the script source", async () => {
    const c = new FakeClient(() => ({ stdout: '{"ok":true}\n' }));
    const source = "function run(argv) { return JSON.stringify({ ok: true }); }";
    const out = await c.jxaArgv(source, ['"; doEvil(); "', "second"]);
    expect(out).toBe('{"ok":true}');
    expect(c.calls).toEqual([
      { command: "osascript", args: ["-l", "JavaScript", "-e", source, "--", '"; doEvil(); "', "second"] },
    ]);
  });

  it("turns an Automation denial into an actionable error", async () => {
    const c = new FakeClient(() => ({ code: 1, stderr: "execution error: Not authorized to send Apple events (-1743)" }));
    await expect(c.jxaArgv("function run() {}")).rejects.toThrow(/Automation\/Accessibility permission/);
  });
});

describe("hasCommand / requireCommand", () => {
  it("resolves through `which` once and caches the answer", async () => {
    const c = new FakeClient(() => ({ stdout: "/opt/homebrew/bin/cliclick\n" }));
    expect(await c.hasCommand("cliclick")).toBe(true);
    expect(await c.hasCommand("cliclick")).toBe(true);
    expect(c.calls).toEqual([{ command: "which", args: ["cliclick"] }]);
  });

  it("names the missing tool and how to install it", async () => {
    const c = new FakeClient(() => ({ code: 1 }));
    await expect(c.requireCommand("blueutil", "Bluetooth control", "brew install blueutil")).rejects.toThrow(MacError);
    await expect(c.requireCommand("blueutil", "Bluetooth control", "brew install blueutil")).rejects.toThrow(
      "Bluetooth control needs `blueutil`. Install it with: brew install blueutil",
    );
  });

  it("keeps the cliclick guidance for mouse tools", async () => {
    const c = new FakeClient(() => ({ code: 1 }));
    await expect(c.click(1, 2, "left")).rejects.toThrow("Mouse control needs `cliclick`. Install it with: brew install cliclick");
  });
});
