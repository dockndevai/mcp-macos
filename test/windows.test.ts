import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Confirmer } from "../src/elicit.js";
import type { GuardClient } from "../src/guard.js";
import { MacClient, MacError, type ExecResult } from "../src/mac/client.js";
import {
  clickMenuItem,
  focusWindow,
  listInstalledApps,
  listMenuItems,
  listWindows,
  mainScreenBounds,
  moveResizeWindow,
  parseMenuList,
  parseWindowList,
  setWindowState,
  tileRect,
} from "../src/mac/windows.js";
import { PolicyError, SecurityPolicy, type SecurityConfig } from "../src/security.js";
import type { ToolContext } from "../src/tools/types.js";
import { windowTools } from "../src/tools/windows.js";

const limits = { maxFileBytes: 1_000, maxOutputBytes: 1_000, commandTimeoutMs: 1_000 };

/** A MacClient whose process runner is replaced, so no real program is started. */
class FakeClient extends MacClient {
  calls: Array<{ command: string; args: string[] }> = [];
  constructor(private readonly reply: (args: string[]) => Partial<ExecResult> = () => ({})) {
    super(limits);
  }
  override run(command: string, args: string[]): Promise<ExecResult> {
    this.calls.push({ command, args });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...this.reply(args) });
  }
  get source(): string {
    return this.calls[0]!.args[3]!;
  }
  /** argv handed to the script (everything after `--`). */
  get argv(): string[] {
    const args = this.calls[0]!.args;
    return args.slice(args.indexOf("--") + 1);
  }
}

const json = (v: unknown) => ({ stdout: `${JSON.stringify(v)}\n` });
const windowOk = { ok: true, app: "Notes", title: "Shopping", index: 2, position: [10, 20], size: [800, 600] };

function makePolicy(overrides: Partial<SecurityConfig> = {}): SecurityPolicy {
  return new SecurityPolicy({
    mode: "admin",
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

function ctx(client: MacClient, policy = makePolicy()): ToolContext {
  return { client, policy, confirm: { confirm: async () => ({ approved: true }) } as unknown as Confirmer, guard: {} as GuardClient };
}

const tool = (name: string) => windowTools.find((t) => t.name === name)!;
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0]!.text!;

describe("parsers", () => {
  it("parses a window list", () => {
    const out = JSON.stringify({
      windows: [{ app: "Notes", title: "Shopping", index: 1, position: { x: 0, y: 25 }, size: { width: 900, height: 700 }, minimized: false, fullscreen: false }],
      truncated: true,
    });
    const r = parseWindowList(out);
    expect(r.truncated).toBe(true);
    expect(r.windows[0]).toMatchObject({ app: "Notes", title: "Shopping", size: { width: 900, height: 700 } });
  });

  it("rejects output that is not the expected JSON", () => {
    expect(() => parseWindowList("not json")).toThrow(MacError);
    expect(() => parseWindowList("[]")).toThrow(MacError);
    expect(() => parseWindowList("{}")).toThrow(MacError);
  });

  it("parses menu titles and menu items", () => {
    expect(parseMenuList(JSON.stringify({ app: "Notes", menus: ["Apple", "File"], items: null, truncated: false }))).toEqual({
      app: "Notes",
      menus: ["Apple", "File"],
      truncated: false,
    });
    const r = parseMenuList(
      JSON.stringify({ app: "Notes", menus: ["File"], menu: "File", items: [{ title: "New Note", enabled: true, hasSubmenu: false }], truncated: false }),
    );
    expect(r.items).toEqual([{ title: "New Note", enabled: true, hasSubmenu: false }]);
  });

  it("lists the available menus when one is not found", () => {
    const out = JSON.stringify({ error: "no_menu", app: "Notes", menus: ["Apple", "File"] });
    expect(() => parseMenuList(out)).toThrow('Available menus: 1: "Apple", 2: "File"');
  });
});

describe("tileRect", () => {
  const screen = { x: 0, y: 25, width: 1440, height: 875 };
  it("splits the visible area", () => {
    expect(tileRect(screen, "left")).toEqual({ x: 0, y: 25, width: 720, height: 875 });
    expect(tileRect(screen, "right")).toEqual({ x: 720, y: 25, width: 720, height: 875 });
    expect(tileRect(screen, "top")).toEqual({ x: 0, y: 25, width: 1440, height: 437 });
    expect(tileRect(screen, "bottom")).toEqual({ x: 0, y: 462, width: 1440, height: 438 });
    expect(tileRect(screen, "maximize")).toEqual(screen);
  });
  it("centers a 60% window and offsets by the screen origin", () => {
    expect(tileRect({ x: 100, y: 0, width: 1000, height: 500 }, "center")).toEqual({ x: 300, y: 100, width: 600, height: 300 });
  });
  it("never leaves the visible area", () => {
    for (const p of ["left", "right", "top", "bottom", "maximize", "center"] as const) {
      const r = tileRect(screen, p);
      expect(r.x).toBeGreaterThanOrEqual(screen.x);
      expect(r.y).toBeGreaterThanOrEqual(screen.y);
      expect(r.x + r.width).toBeLessThanOrEqual(screen.x + screen.width);
      expect(r.y + r.height).toBeLessThanOrEqual(screen.y + screen.height);
    }
  });
});

describe("system calls", () => {
  it("lists windows with the app and limit as argv", async () => {
    const c = new FakeClient(() => json({ windows: [], truncated: false }));
    await listWindows(c, { app: 'Notes"; evil(); "', limit: 50 });
    expect(c.calls[0]!.command).toBe("osascript");
    expect(c.argv).toEqual(['Notes"; evil(); "', "50"]);
    expect(c.source).not.toContain("evil");
  });

  it("reports an unknown app", async () => {
    const c = new FakeClient(() => json({ error: "no_app" }));
    await expect(listWindows(c, { app: "Nope", limit: 5 })).rejects.toThrow('No running app named "Nope"');
  });

  it("passes the window target through argv and keeps it out of the source", async () => {
    const c = new FakeClient(() => json(windowOk));
    const r = await focusWindow(c, { app: "Notes", title: "A 'quoted' \" title", index: 3 });
    expect(c.argv).toEqual(["Notes", "A 'quoted' \" title", "3"]);
    expect(c.source).not.toContain("quoted");
    expect(c.source).toContain("AXRaise");
    expect(r.index).toBe(2);
  });

  it("sends empty argv for the frontmost app's front window", async () => {
    const c = new FakeClient(() => json(windowOk));
    await focusWindow(c, {});
    expect(c.argv).toEqual(["", "", ""]);
  });

  it("lists the available titles when a window is not found or ambiguous", async () => {
    const titles = ["Inbox", "Inbox", "Drafts"];
    const missing = new FakeClient(() => json({ error: "not_found", app: "Mail", titles }));
    await expect(focusWindow(missing, { app: "Mail", title: "Sent" })).rejects.toThrow(
      'No window of Mail matches. Available windows: 1: "Inbox", 2: "Inbox", 3: "Drafts"',
    );
    const dup = new FakeClient(() => json({ error: "ambiguous", app: "Mail", titles }));
    await expect(focusWindow(dup, { app: "Mail", title: "Inbox" })).rejects.toThrow(/Several windows of Mail are titled "Inbox"; pass `index`/);
  });

  it("moves and resizes with integers in argv, and leaves the unused part empty", async () => {
    const both = new FakeClient(() => json(windowOk));
    await moveResizeWindow(both, { app: "Notes" }, { position: { x: 10, y: -20 }, size: { width: 800, height: 600 } });
    expect(both.argv).toEqual(["Notes", "", "", "10", "-20", "800", "600"]);
    const moveOnly = new FakeClient(() => json(windowOk));
    await moveResizeWindow(moveOnly, {}, { position: { x: 1, y: 2 } });
    expect(moveOnly.argv).toEqual(["", "", "", "1", "2", "", ""]);
  });

  it("maps window states to fixed accessibility attributes", async () => {
    const cases = [
      ["minimize", "AXMinimized", "true"],
      ["restore", "AXMinimized", "false"],
      ["fullscreen", "AXFullScreen", "true"],
      ["exit_fullscreen", "AXFullScreen", "false"],
    ] as const;
    for (const [action, attribute, value] of cases) {
      const c = new FakeClient(() => json(windowOk));
      await setWindowState(c, { app: "Notes" }, action);
      expect(c.argv.slice(3)).toEqual([attribute, value]);
    }
  });

  it("reads the screen bounds and refuses a headless machine", async () => {
    const ok = new FakeClient(() => json({ x: 0, y: 25, width: 1440, height: 875 }));
    expect(await mainScreenBounds(ok)).toEqual({ x: 0, y: 25, width: 1440, height: 875 });
    const none = new FakeClient(() => json({ error: "no_screen" }));
    await expect(mainScreenBounds(none)).rejects.toThrow("No screen is available");
  });

  it("lists menus and clicks a menu item with every title in argv", async () => {
    const list = new FakeClient(() => json({ app: "Notes", menus: ["File"], menu: "File", items: [], truncated: false }));
    await listMenuItems(list, { app: "Notes", menu: "File", limit: 10 });
    expect(list.argv).toEqual(["Notes", "File", "10"]);

    const click = new FakeClient(() => json({ ok: true, app: "Notes" }));
    await clickMenuItem(click, { app: "Notes", menu: "File", item: "Export As", submenu: "PDF…" });
    expect(click.argv).toEqual(["Notes", "File", "Export As", "PDF…"]);
    expect(click.source).not.toContain("Export As");
  });

  it("explains a disabled or missing menu item", async () => {
    const disabled = new FakeClient(() => json({ error: "disabled", app: "Notes" }));
    await expect(clickMenuItem(disabled, { menu: "File", item: "Save" })).rejects.toThrow("disabled");
    const missing = new FakeClient(() => json({ error: "no_item", app: "Notes", available: ["New Note", "Close"] }));
    await expect(clickMenuItem(missing, { menu: "File", item: "Save" })).rejects.toThrow('Available items: 1: "New Note", 2: "Close"');
  });
});

describe("listInstalledApps", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function fixture(): Promise<string[]> {
    dir = await mkdtemp(join(tmpdir(), "apps-"));
    const apps = join(dir, "Applications");
    const user = join(dir, "UserApps");
    for (const p of [
      join(apps, "Zed.app"),
      join(apps, "alpha.app"),
      join(apps, "Utilities", "Disk Tool.app"),
      join(apps, "Suite", "Writer.app"),
      join(apps, "Suite", "Deep", "Hidden.app"),
      join(apps, "Zed.app", "Contents", "Inner.app"),
      join(apps, "Plain Folder"),
      join(user, "Mine.app"),
    ]) {
      await mkdir(p, { recursive: true });
    }
    return [apps, join(apps, "Utilities"), join(dir, "missing"), user];
  }

  it("finds bundles one level deep plus one level of subfolders, sorted by name", async () => {
    const roots = await fixture();
    const r = await listInstalledApps({ limit: 50, roots });
    expect(r.apps.map((a) => a.name)).toEqual(["alpha", "Disk Tool", "Mine", "Writer", "Zed"]);
    expect(r.apps[0]).toEqual({ name: "alpha", path: join(roots[0]!, "alpha.app") });
    expect(r.truncated).toBe(false);
  });

  it("filters, caps and applies the path predicate", async () => {
    const roots = await fixture();
    expect((await listInstalledApps({ limit: 50, roots, filter: "ZED" })).apps.map((a) => a.name)).toEqual(["Zed"]);
    const capped = await listInstalledApps({ limit: 2, roots });
    expect(capped).toMatchObject({ total: 5, truncated: true });
    expect(capped.apps).toHaveLength(2);
    const allowed = await listInstalledApps({ limit: 50, roots, allow: (p) => !p.includes("UserApps") });
    expect(allowed.apps.map((a) => a.name)).not.toContain("Mine");
  });
});

describe("tools", () => {
  const expected: Record<string, "read" | "write" | "admin"> = {
    list_windows: "read",
    list_installed_apps: "read",
    list_menu_items: "read",
    focus_window: "write",
    move_resize_window: "write",
    set_window_state: "write",
    tile_window: "write",
    click_menu_item: "admin",
  };

  it("declares the intended capability, and click_menu_item is a non-destructive input tool", () => {
    expect(Object.fromEntries(windowTools.map((t) => [t.name, t.capability]))).toEqual(expected);
    expect(tool("click_menu_item").destructive).toBe(false);
    for (const t of windowTools.filter((t) => t.capability === "write")) expect(t.destructive, t.name).toBeUndefined();
  });

  it("refuses click_menu_item without MACOS_ALLOW_INPUT", async () => {
    const c = new FakeClient(() => json({ ok: true, app: "Notes" }));
    const args = { menu: "File", item: "Save" };
    await expect(tool("click_menu_item").handler(args, ctx(c))).rejects.toThrow(PolicyError);
    expect(c.calls).toHaveLength(0);
    await tool("click_menu_item").handler(args, ctx(c, makePolicy({ allowInput: true })));
    expect(c.calls).toHaveLength(1);
  });

  it("refuses write tools in read-only mode", async () => {
    const c = new FakeClient();
    const policy = makePolicy({ mode: "read-only" });
    await expect(tool("focus_window").handler({}, ctx(c, policy))).rejects.toThrow(PolicyError);
    await expect(tool("tile_window").handler({ position: "left" }, ctx(c, policy))).rejects.toThrow(PolicyError);
    expect(c.calls).toHaveLength(0);
  });

  it("honours dry-run in every mutating tool", async () => {
    const policy = makePolicy({ dryRun: true, allowInput: true });
    const calls: Array<[string, Record<string, unknown>]> = [
      ["focus_window", { app: "Notes" }],
      ["move_resize_window", { x: 1, y: 2 }],
      ["set_window_state", { action: "minimize" }],
      ["tile_window", { position: "left" }],
      ["click_menu_item", { menu: "File", item: "Save" }],
    ];
    for (const [name, args] of calls) {
      const c = new FakeClient();
      const r = await tool(name).handler(args, ctx(c, policy));
      expect(text(r), name).toMatch(/^\[dry-run\] Would /);
      expect(c.calls, name).toHaveLength(0);
    }
  });

  it("move_resize_window needs complete pairs and something to change", async () => {
    const c = new FakeClient(() => json(windowOk));
    for (const args of [{ x: 1 }, { width: 5 }, {}]) {
      const r = await tool("move_resize_window").handler(args, ctx(c));
      expect(text(r)).not.toMatch(/^\{/);
    }
    expect(c.calls).toHaveLength(0);
  });

  it("move_resize_window range-checks integers in its schema", () => {
    const { x, width } = tool("move_resize_window").config.inputSchema as Record<string, import("zod").ZodTypeAny>;
    expect(x!.safeParse(1.5).success).toBe(false);
    expect(x!.safeParse(1_000_000).success).toBe(false);
    expect(x!.safeParse(-300).success).toBe(true);
    expect(width!.safeParse(0).success).toBe(false);
    expect(width!.safeParse(1200).success).toBe(true);
  });

  it("tile_window measures the screen, then moves and resizes the window", async () => {
    const c = new FakeClient((args) =>
      args[3]!.includes("NSScreen") ? json({ x: 0, y: 25, width: 1440, height: 875 }) : json(windowOk),
    );
    const r = await tool("tile_window").handler({ app: "Notes", position: "right" }, ctx(c));
    expect(c.calls).toHaveLength(2);
    expect(c.calls[1]!.args.slice(c.calls[1]!.args.indexOf("--") + 1)).toEqual(["Notes", "", "", "720", "25", "720", "875"]);
    expect(JSON.parse(text(r))).toMatchObject({ tiled: "right", app: "Notes" });
  });

  it("list_installed_apps and list_windows return JSON", async () => {
    const apps = await tool("list_installed_apps").handler({ filter: "zzz-no-such-app", limit: 5 }, ctx(new FakeClient()));
    expect(JSON.parse(text(apps))).toEqual({ apps: [], total: 0, truncated: false });
    const wins = await tool("list_windows").handler({}, ctx(new FakeClient(() => json({ windows: [], truncated: false }))));
    expect(JSON.parse(text(wins))).toEqual({ windows: [], truncated: false });
  });
});
