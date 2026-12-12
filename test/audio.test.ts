import { describe, expect, it } from "vitest";
import {
  activateApp,
  controlMedia,
  getVolume,
  nowPlaying,
  parseVolumeSettings,
  quitApp,
  setAppVisible,
  setVolume,
} from "../src/mac/audio.js";
import { MacClient, MacError, type ExecResult } from "../src/mac/client.js";
import { PolicyError, SecurityPolicy, type SecurityConfig } from "../src/security.js";
import { audioTools } from "../src/tools/audio.js";
import type { ToolContext, ToolResult } from "../src/tools/types.js";

const limits = { maxFileBytes: 1_000, maxOutputBytes: 10_000, commandTimeoutMs: 1_000 };

interface Call {
  command: string;
  args: string[];
  input?: string;
}

/** A MacClient whose process runner is replaced, so no real program is started. */
class FakeClient extends MacClient {
  calls: Call[] = [];
  constructor(private readonly reply: (call: Call) => string = () => "") {
    super(limits);
  }
  override run(command: string, args: string[], opts: { input?: string } = {}): Promise<ExecResult> {
    const call = { command, args, input: opts.input };
    this.calls.push(call);
    return Promise.resolve({ code: 0, stdout: this.reply(call), stderr: "", timedOut: false });
  }
}

/** The argv handed to the script: everything after `--`. */
const scriptArgv = (call: Call) => call.args.slice(call.args.indexOf("--") + 1);
/** The script source: every `-e` value, joined. */
const scriptSource = (call: Call) =>
  call.args.filter((_, i) => call.args[i - 1] === "-e").join("\n") + (call.input ?? "");

function makePolicy(overrides: Partial<SecurityConfig> = {}): SecurityPolicy {
  return new SecurityPolicy({
    mode: "read-write",
    pathAllowlist: [],
    protectedPaths: [],
    allowExec: false,
    commandAllowlist: [],
    allowDelete: false,
    allowInput: false,
    dryRun: false,
    auditLog: false,
    requireHumanApproval: false,
    ...overrides,
  });
}

function call(name: string, args: Record<string, unknown>, client: MacClient, policy = makePolicy()): Promise<ToolResult> {
  const tool = audioTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(args, { client, policy } as unknown as ToolContext);
}

const text = (r: ToolResult) => (r.content[0] as { text: string }).text;

describe("parseVolumeSettings", () => {
  it("reads every level and the mute state", () => {
    expect(parseVolumeSettings("output volume:50, input volume:75, alert volume:100, output muted:false")).toEqual({
      output: 50,
      input: 75,
      alert: 100,
      muted: false,
    });
  });

  it("reports null for a device without a software volume control", () => {
    expect(
      parseVolumeSettings("output volume:missing value, input volume:missing value, alert volume:100, output muted:missing value"),
    ).toEqual({ output: null, input: null, alert: 100, muted: null });
  });
});

describe("volume", () => {
  it("getVolume asks osascript for the volume settings", async () => {
    const c = new FakeClient(() => "output volume:31, input volume:50, alert volume:100, output muted:true\n");
    expect(await getVolume(c)).toEqual({ output: 31, input: 50, alert: 100, muted: true });
    expect(c.calls[0]).toMatchObject({ command: "osascript", input: "get volume settings" });
  });

  it("setVolume passes levels as argv and clamps them", async () => {
    const c = new FakeClient();
    await setVolume(c, { output: 140, input: 20.6, muted: false });
    expect(scriptArgv(c.calls[0])).toEqual(["100", "21"]);
    const source = scriptSource(c.calls[0]);
    expect(source).toContain("set volume output volume ((item 1 of argv) as integer)");
    expect(source).toContain("set volume input volume ((item 2 of argv) as integer)");
    expect(source).toContain("set volume output muted false");
    expect(source).not.toMatch(/\b(100|21)\b/);
  });

  it("setVolume refuses an empty change", async () => {
    await expect(setVolume(new FakeClient(), {})).rejects.toThrow(MacError);
  });

  it("set_volume applies a delta to the current output level", async () => {
    let level = 40;
    const c = new FakeClient((k) => {
      if (k.input === "get volume settings") return `output volume:${level}, input volume:50, alert volume:100, output muted:false`;
      level = Number(scriptArgv(k)[0]);
      return "";
    });
    const r = await call("set_volume", { delta: 75 }, c);
    expect(JSON.parse(text(r)).output).toBe(100);
  });

  it("set_volume rejects output together with delta, and an empty request, without running anything", async () => {
    const c = new FakeClient();
    expect(text(await call("set_volume", { output: 10, delta: 5 }, c))).toMatch(/either/);
    expect(text(await call("set_volume", {}, c))).toMatch(/Nothing to change/);
    expect(c.calls).toEqual([]);
  });
});

describe("media players", () => {
  const playing = { player: "Spotify", state: "playing", track: { name: "Song", artist: "Artist" } };

  it("nowPlaying returns what the script reports", async () => {
    const c = new FakeClient(() => JSON.stringify([playing]));
    expect(await nowPlaying(c)).toEqual([playing]);
    expect(c.calls[0].args.slice(0, 2)).toEqual(["-l", "JavaScript"]);
  });

  it("only addresses a player after checking that it is running", async () => {
    const c = new FakeClient(() => "[]");
    await nowPlaying(c);
    expect(scriptSource(c.calls[0])).toContain("KNOWN.filter(isRunning).map(status)");
  });

  it("controlMedia sends the player and action as argv", async () => {
    const c = new FakeClient(() => JSON.stringify(playing));
    expect(await controlMedia(c, "next", "auto")).toEqual(playing);
    expect(scriptArgv(c.calls[0])).toEqual(["auto", "next"]);
  });

  it("surfaces a script-level error as a MacError", async () => {
    const c = new FakeClient(() => JSON.stringify({ error: "No supported media player (Spotify, Music) is running." }));
    await expect(controlMedia(c, "pause", "auto")).rejects.toThrow(/No supported media player/);
  });

  it("reports an unparseable reply", async () => {
    await expect(nowPlaying(new FakeClient(() => "not json"))).rejects.toThrow(/Unexpected reply/);
  });
});

describe("app lifecycle", () => {
  const hostile = 'Safari"); doEvil(); ("';

  it("passes the app name as argv, never inside the script", async () => {
    for (const run of [
      (c: FakeClient) => activateApp(c, hostile),
      (c: FakeClient) => quitApp(c, hostile),
      (c: FakeClient) => setAppVisible(c, hostile, false),
    ]) {
      const c = new FakeClient(() => "{}");
      await run(c);
      expect(scriptArgv(c.calls[0])[0]).toBe(hostile);
      expect(scriptSource(c.calls[0])).not.toContain("doEvil");
    }
  });

  it("hide and show map to fixed words", async () => {
    const c = new FakeClient(() => "{}");
    await setAppVisible(c, "Notes", false);
    await setAppVisible(c, "Notes", true);
    expect(c.calls.map((k) => scriptArgv(k)[1])).toEqual(["hide", "show"]);
  });

  it("quit never launches an app that is not running", async () => {
    const c = new FakeClient(() => "{}");
    await quitApp(c, "Notes");
    const source = scriptSource(c.calls[0]);
    expect(source.indexOf("app.running()")).toBeGreaterThan(-1);
    expect(source.indexOf("app.running()")).toBeLessThan(source.indexOf("app.quit()"));
  });
});

describe("audio tools — access model", () => {
  const capabilities = Object.fromEntries(audioTools.map((t) => [t.name, t.capability]));

  it("declares reads as read and every change as write", () => {
    expect(capabilities).toEqual({
      get_volume: "read",
      set_volume: "write",
      now_playing: "read",
      control_media: "write",
      activate_app: "write",
      hide_app: "write",
      quit_app: "write",
    });
  });

  const writes: Array<[string, Record<string, unknown>]> = [
    ["set_volume", { output: 30 }],
    ["control_media", { action: "pause" }],
    ["activate_app", { app: "Notes" }],
    ["hide_app", { app: "Notes" }],
    ["quit_app", { app: "Notes" }],
  ];

  it.each(writes)("%s is refused in read-only mode", async (name, args) => {
    const c = new FakeClient();
    await expect(call(name, args, c, makePolicy({ mode: "read-only" }))).rejects.toThrow(PolicyError);
    expect(c.calls).toEqual([]);
  });

  it.each(writes)("%s honours dry-run", async (name, args) => {
    const c = new FakeClient();
    expect(text(await call(name, args, c, makePolicy({ dryRun: true })))).toMatch(/^\[dry-run\]/);
    expect(c.calls).toEqual([]);
  });

  it("read tools work in read-only mode", async () => {
    const c = new FakeClient((k) => (k.input ? "output volume:10, input volume:10, alert volume:10, output muted:false" : "[]"));
    const policy = makePolicy({ mode: "read-only" });
    expect(JSON.parse(text(await call("get_volume", {}, c, policy))).output).toBe(10);
    expect(JSON.parse(text(await call("now_playing", {}, c, policy)))).toEqual({ players: [] });
  });
});
