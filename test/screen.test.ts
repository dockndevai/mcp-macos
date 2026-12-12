import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MacClient, MacError, type ExecResult } from "../src/mac/client.js";
import {
  capturePng,
  clipboardInfo,
  drag,
  frontWindowBounds,
  getClipboardImage,
  inspectUi,
  listDisplays,
  parseBounds,
  parseClipboardInfo,
  parseDisplays,
  parseUiTree,
  pngWidth,
  pressElement,
  scroll,
  setClipboardImage,
} from "../src/mac/screen.js";
import { PolicyError, SecurityPolicy, type SecurityConfig } from "../src/security.js";
import { screenTools } from "../src/tools/screen.js";
import type { ToolContext } from "../src/tools/types.js";

const limits = { maxFileBytes: 1_000, maxOutputBytes: 1_000, commandTimeoutMs: 1_000 };

type Call = { command: string; args: string[] };

/** A MacClient whose process runner is replaced, so no real program is started. */
class FakeClient extends MacClient {
  calls: Call[] = [];
  constructor(private readonly reply: (command: string, args: string[]) => Partial<ExecResult> | Promise<Partial<ExecResult>> = () => ({})) {
    super(limits);
  }
  override async run(command: string, args: string[]): Promise<ExecResult> {
    this.calls.push({ command, args });
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...(await this.reply(command, args)) };
  }
}

/** A minimal PNG header: signature + IHDR with the given width. */
function fakePng(width: number): Buffer {
  const b = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  return b;
}

/** The last argument of a `screencapture` / `sips` / `osascript … --` call: the temp file. */
const lastArg = (args: string[]) => args[args.length - 1]!;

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

function ctx(client: MacClient, policy: SecurityPolicy): ToolContext {
  return {
    client,
    policy,
    confirm: { confirm: async () => ({ approved: true }) } as unknown as ToolContext["confirm"],
    guard: { enforce: async () => {} } as unknown as ToolContext["guard"],
  };
}

const tool = (name: string) => {
  const t = screenTools.find((t) => t.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

describe("capturePng", () => {
  it("captures a rectangle with -R and removes the temp file", async () => {
    let file = "";
    const c = new FakeClient(async (_cmd, args) => {
      file = lastArg(args);
      await fs.writeFile(file, fakePng(400));
      return {};
    });
    const data = await capturePng(c, { rect: { x: 10, y: -20, width: 300, height: 200 } });
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]!.command).toBe("screencapture");
    expect(c.calls[0]!.args.slice(0, 5)).toEqual(["-x", "-t", "png", "-R", "10,-20,300,200"]);
    expect(path.dirname(file)).toBe(os.tmpdir());
    expect(Buffer.from(data, "base64").length).toBe(32);
    await expect(fs.access(file)).rejects.toThrow();
  });

  it("captures one display with -D", async () => {
    const c = new FakeClient(async (_c, args) => {
      await fs.writeFile(lastArg(args), fakePng(10));
      return {};
    });
    await capturePng(c, { display: 2 });
    expect(c.calls[0]!.args.slice(0, 5)).toEqual(["-x", "-t", "png", "-D", "2"]);
  });

  it("refuses a rectangle together with a display", async () => {
    const c = new FakeClient();
    await expect(capturePng(c, { rect: { x: 0, y: 0, width: 1, height: 1 }, display: 1 })).rejects.toThrow(MacError);
    expect(c.calls).toEqual([]);
  });

  it("downsizes with sips only when the image is wider than maxWidth", async () => {
    const wide = new FakeClient(async (cmd, args) => {
      if (cmd === "screencapture") await fs.writeFile(lastArg(args), fakePng(2000));
      return {};
    });
    await capturePng(wide, {}, 800);
    expect(wide.calls.map((c) => c.command)).toEqual(["screencapture", "sips"]);
    expect(wide.calls[1]!.args.slice(0, 2)).toEqual(["--resampleWidth", "800"]);

    const narrow = new FakeClient(async (cmd, args) => {
      if (cmd === "screencapture") await fs.writeFile(lastArg(args), fakePng(500));
      return {};
    });
    await capturePng(narrow, {}, 800);
    expect(narrow.calls.map((c) => c.command)).toEqual(["screencapture"]);
  });

  it("explains the Screen Recording permission and still removes the temp file", async () => {
    let file = "";
    const c = new FakeClient((_cmd, args) => {
      file = lastArg(args);
      return { code: 1, stderr: "could not create image from display" };
    });
    await expect(capturePng(c, {})).rejects.toThrow(/Screen Recording permission/);
    await expect(fs.access(file)).rejects.toThrow();
  });
});

describe("pngWidth", () => {
  it("reads the width and rejects other data", () => {
    expect(pngWidth(fakePng(1234))).toBe(1234);
    expect(pngWidth(Buffer.from("not a png at all, just text........"))).toBeUndefined();
  });
});

describe("window bounds", () => {
  it("parses bounds and the no-window answer", () => {
    expect(parseBounds('{"x":10,"y":40,"width":800,"height":600}')).toEqual({ x: 10, y: 40, width: 800, height: 600 });
    expect(parseBounds('{"error":"no-window"}')).toBeNull();
    expect(() => parseBounds("garbage")).toThrow(MacError);
  });

  it("passes the app name as argv, never in the script source", async () => {
    const c = new FakeClient(() => ({ stdout: '{"x":0,"y":30,"width":640,"height":480}\n' }));
    const rect = await frontWindowBounds(c, '"; do shell script "evil" ; "');
    expect(rect).toEqual({ x: 0, y: 30, width: 640, height: 480 });
    const args = c.calls[0]!.args;
    expect(args.slice(0, 2)).toEqual(["-l", "JavaScript"]);
    expect(args.slice(args.indexOf("--") + 1)).toEqual(['"; do shell script "evil" ; "']);
    expect(args[3]).not.toContain("evil");
  });

  it("names the app that has no window", async () => {
    const c = new FakeClient(() => ({ stdout: '{"error":"no-window"}' }));
    await expect(frontWindowBounds(c, "Notes")).rejects.toThrow("'Notes' has no open window.");
  });
});

describe("displays", () => {
  const fixture = JSON.stringify({
    SPDisplaysDataType: [
      {
        _name: "Example GPU",
        spdisplays_ndrvs: [
          {
            _name: "Side Monitor",
            _spdisplays_pixels: "1920 x 1080",
            _spdisplays_resolution: "1920 x 1080 @ 60.00Hz",
          },
          {
            _name: "Built-in Display",
            _spdisplays_pixels: "3024 x 1964",
            _spdisplays_resolution: "1512 x 982 @ 120.00Hz",
            spdisplays_main: "spdisplays_yes",
            spdisplays_retina: "spdisplays_yes",
          },
        ],
      },
      { _name: "GPU without screens" },
    ],
  });

  it("lists the main display first with its scale", () => {
    expect(parseDisplays(fixture)).toEqual([
      {
        display: 1,
        name: "Built-in Display",
        main: true,
        width: 1512,
        height: 982,
        pixelWidth: 3024,
        pixelHeight: 1964,
        scale: 2,
        retina: true,
      },
      {
        display: 2,
        name: "Side Monitor",
        main: false,
        width: 1920,
        height: 1080,
        pixelWidth: 1920,
        pixelHeight: 1080,
        scale: 1,
        retina: false,
      },
    ]);
  });

  it("copes with no displays and rejects bad JSON", () => {
    expect(parseDisplays('{"SPDisplaysDataType":[{"_name":"GPU"}]}')).toEqual([]);
    expect(() => parseDisplays("nope")).toThrow(MacError);
  });

  it("runs system_profiler with a timeout-bound argv", async () => {
    const c = new FakeClient(() => ({ stdout: fixture }));
    expect(await listDisplays(c)).toHaveLength(2);
    expect(c.calls).toEqual([{ command: "system_profiler", args: ["SPDisplaysDataType", "-json"] }]);
  });
});

describe("inspect_ui", () => {
  const tree = JSON.stringify({
    app: "Example",
    truncated: false,
    elements: [
      { depth: 0, role: "AXWindow", subrole: "AXStandardWindow", title: "Doc", description: null, value: null, enabled: true, x: 0, y: 30, width: 800, height: 600 },
      { depth: 1, role: "AXButton", subrole: null, title: "Save", description: "save", value: null, enabled: true, x: 10, y: 40, width: 60, height: 24 },
    ],
  });

  it("parses the tree and the no-window case", () => {
    const t = parseUiTree(tree);
    expect(t.app).toBe("Example");
    expect(t.elements.map((e) => e.role)).toEqual(["AXWindow", "AXButton"]);
    expect(() => parseUiTree('{"error":"no-window","app":"Example"}')).toThrow("Example has no open window.");
  });

  it("passes app, depth and limit as argv", async () => {
    const c = new FakeClient(() => ({ stdout: tree }));
    await inspectUi(c, { app: "Example", maxDepth: 3, limit: 50 });
    const args = c.calls[0]!.args;
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["Example", "3", "50"]);
  });
});

describe("pressElement", () => {
  it("passes label, role and index as argv and returns the pressed element", async () => {
    const el = { index: 1, role: "AXButton", title: "OK", description: null, x: 5, y: 6 };
    const c = new FakeClient(() => ({ stdout: JSON.stringify({ status: "pressed", element: el }) }));
    const label = 'OK"); evil("';
    expect(await pressElement(c, { app: "Example", role: "AXButton", label, index: 1 })).toEqual(el);
    const args = c.calls[0]!.args;
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["Example", "AXButton", label, "1"]);
    expect(args[3]).not.toContain("evil");
  });

  it("lists the candidates when several elements match", async () => {
    const candidates = [
      { index: 0, role: "AXButton", title: "Close", description: null, x: 1, y: 2 },
      { index: 1, role: "AXButton", title: "Close", description: null, x: 30, y: 2 },
    ];
    const c = new FakeClient(() => ({ stdout: JSON.stringify({ status: "ambiguous", candidates }) }));
    await expect(pressElement(c, { label: "Close" })).rejects.toThrow(/pass `index`.*\[0\] AXButton "Close" at 1,2; \[1\]/);
  });

  it("lists nearby titled elements when nothing matches", async () => {
    const candidates = [{ index: -1, role: "AXButton", title: "Cancel", description: null, x: 1, y: 2 }];
    const c = new FakeClient(() => ({ stdout: JSON.stringify({ status: "none", candidates }) }));
    await expect(pressElement(c, { label: "Nope", role: "AXButton" })).rejects.toThrow(
      'No element matches "Nope" with role AXButton. Elements with a title: AXButton "Cancel" at 1,2',
    );
  });
});

describe("clipboard", () => {
  it("parses clipboard types into kinds", () => {
    expect(parseClipboardInfo("«class PNGf»\t48213\n«class TIFF»\t90210\nutf8\t12\nfurl\t40\nweird\t3\n")).toEqual([
      { type: "PNGf", kind: "image/png", bytes: 48213 },
      { type: "TIFF", kind: "image/tiff", bytes: 90210 },
      { type: "utf8", kind: "text", bytes: 12 },
      { type: "furl", kind: "file", bytes: 40 },
      { type: "weird", kind: "other", bytes: 3 },
    ]);
    expect(parseClipboardInfo("")).toEqual([]);
  });

  it("clipboard_info runs a pure script with no app involved", async () => {
    const c = new FakeClient(() => ({ stdout: "utf8\t5\n" }));
    expect(await clipboardInfo(c)).toEqual([{ type: "utf8", kind: "text", bytes: 5 }]);
    expect(c.calls[0]!.command).toBe("osascript");
    expect(c.calls[0]!.args.join(" ")).not.toContain("tell application");
  });

  it("get_clipboard_image writes to a temp path passed as argv, reads it back and removes it", async () => {
    let file = "";
    const c = new FakeClient(async (_cmd, args) => {
      file = lastArg(args);
      await fs.writeFile(file, fakePng(64));
      return {};
    });
    const data = await getClipboardImage(c);
    expect(Buffer.from(data, "base64")).toEqual(fakePng(64));
    expect(path.dirname(file)).toBe(os.tmpdir());
    const args = c.calls[0]!.args;
    expect(args.slice(0, args.indexOf("--")).join("\n")).not.toContain("mcp-macos");
    expect(args.slice(args.indexOf("--") + 1)).toEqual([file]);
    await expect(fs.access(file)).rejects.toThrow();
  });

  it("get_clipboard_image says so when the clipboard has no image", async () => {
    const c = new FakeClient(() => ({ code: 1, stderr: "27:39: execution error: Can’t make clipboard into type «class PNGf». (-1700)" }));
    await expect(getClipboardImage(c)).rejects.toThrow("The clipboard holds no image.");
  });

  it("set_clipboard_image picks the class from the extension and passes the path as argv", async () => {
    const c = new FakeClient();
    await setClipboardImage(c, "/tmp/a b/photo.JPG");
    const args = c.calls[0]!.args;
    const source = args.slice(0, args.indexOf("--")).join("\n");
    expect(source).toContain("«class JPEG»");
    expect(source).not.toContain("/tmp/a b");
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["/tmp/a b/photo.JPG"]);
    await expect(setClipboardImage(c, "/tmp/notes.txt")).rejects.toThrow(/Unsupported image type/);
  });
});

describe("mouse", () => {
  it("drag sends press, wait and release to cliclick, with = for negative coordinates", async () => {
    const c = new FakeClient(() => ({ stdout: "/opt/homebrew/bin/cliclick\n" }));
    await drag(c, { x: 10, y: 20 }, { x: -30, y: 40 }, 200);
    expect(c.calls).toEqual([
      { command: "which", args: ["cliclick"] },
      { command: "cliclick", args: ["dd:10,20", "w:200", "du:=-30,40"] },
    ]);
  });

  it("drag explains how to install cliclick", async () => {
    const c = new FakeClient(() => ({ code: 1 }));
    await expect(drag(c, { x: 1, y: 1 }, { x: 2, y: 2 }, 0)).rejects.toThrow("brew install cliclick");
  });

  it("scroll passes integer amounts as argv", async () => {
    const c = new FakeClient(() => ({ stdout: "{}" }));
    await scroll(c, -300, 0);
    const args = c.calls[0]!.args;
    expect(args.slice(0, 2)).toEqual(["-l", "JavaScript"]);
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["-300", "0"]);
    expect(args[3]).toContain("CGEventCreateScrollWheelEvent2");
  });
});

describe("screen tools", () => {
  it("declares the intended capabilities", () => {
    const caps = Object.fromEntries(screenTools.map((t) => [t.name, t.capability]));
    expect(caps).toEqual({
      screenshot_region: "read",
      screenshot_window: "read",
      list_displays: "read",
      inspect_ui: "read",
      clipboard_info: "read",
      get_clipboard_image: "read",
      set_clipboard_image: "write",
      click_element: "admin",
      drag: "admin",
      scroll: "admin",
    });
    for (const name of ["click_element", "drag", "scroll"]) expect(tool(name).destructive).toBe(false);
  });

  it("refuses the GUI-input tools without MACOS_ALLOW_INPUT", async () => {
    const client = new FakeClient();
    const c = ctx(client, makePolicy({ allowInput: false }));
    await expect(tool("click_element").handler({ label: "OK" }, c)).rejects.toThrow(PolicyError);
    await expect(tool("drag").handler({ fromX: 1, fromY: 1, toX: 2, toY: 2 }, c)).rejects.toThrow(PolicyError);
    await expect(tool("scroll").handler({ direction: "down" }, c)).rejects.toThrow(PolicyError);
    expect(client.calls).toEqual([]);
  });

  it("honours dry-run for every non-read tool", async () => {
    const client = new FakeClient();
    const c = ctx(client, makePolicy({ allowInput: true, dryRun: true }));
    const texts = [
      await tool("click_element").handler({ label: "OK" }, c),
      await tool("drag").handler({ fromX: 1, fromY: 1, toX: 2, toY: 2 }, c),
      await tool("scroll").handler({ direction: "down" }, c),
      await tool("set_clipboard_image").handler({ path: "/tmp/x.png" }, c),
    ].map((r) => (r.content[0] as { text: string }).text);
    for (const t of texts) expect(t).toMatch(/^\[dry-run\] Would /);
    expect(client.calls).toEqual([]);
  });

  it("scroll maps the direction to wheel deltas", async () => {
    const client = new FakeClient(() => ({ stdout: "{}" }));
    const c = ctx(client, makePolicy({ allowInput: true }));
    await tool("scroll").handler({ direction: "down", amount: 120 }, c);
    await tool("scroll").handler({ direction: "left", amount: 50 }, c);
    const argvOf = (i: number) => client.calls[i]!.args.slice(client.calls[i]!.args.indexOf("--") + 1);
    expect(argvOf(0)).toEqual(["-120", "0"]);
    expect(argvOf(1)).toEqual(["0", "50"]);
  });

  it("set_clipboard_image refuses a path outside the allowlist", async () => {
    const client = new FakeClient();
    const c = ctx(client, makePolicy({ pathAllowlist: ["/Users/me/pictures"] }));
    await expect(tool("set_clipboard_image").handler({ path: "/etc/secret.png" }, c)).rejects.toThrow(/allowlist/);
    expect(client.calls).toEqual([]);
  });

  it("screenshot_region needs all four rectangle fields", async () => {
    const c = ctx(new FakeClient(), makePolicy({ mode: "read-only" }));
    await expect(tool("screenshot_region").handler({ x: 1, y: 2 }, c)).rejects.toThrow(/all of x, y, width and height/);
  });

  it("screenshot_region returns an image block", async () => {
    const client = new FakeClient(async (_cmd, args) => {
      await fs.writeFile(lastArg(args), fakePng(10));
      return {};
    });
    const r = await tool("screenshot_region").handler({ display: 1 }, ctx(client, makePolicy({ mode: "read-only" })));
    expect(r.content.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);
  });
});
