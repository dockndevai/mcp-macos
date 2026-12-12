import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Confirmer } from "../src/elicit.js";
import type { GuardClient } from "../src/guard.js";
import { MacClient, MacError, type ExecResult } from "../src/mac/client.js";
import {
  copyPath,
  createDirectory,
  movePath,
  parseMdfind,
  parseMdls,
  quickLook,
  readFileBase64,
  searchFiles,
} from "../src/mac/files.js";
import { PolicyError, SecurityPolicy, type SecurityConfig } from "../src/security.js";
import { fileTools } from "../src/tools/files.js";
import type { ToolContext, ToolDef } from "../src/tools/types.js";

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

let base: string;
let allowed: string;
let outside: string;

const makePolicy = (overrides: Partial<SecurityConfig> = {}) =>
  new SecurityPolicy({
    mode: "admin",
    pathAllowlist: [allowed],
    protectedPaths: [],
    allowExec: false,
    commandAllowlist: [],
    allowDelete: true,
    allowInput: false,
    dryRun: false,
    auditLog: false,
    requireHumanApproval: false,
    ...overrides,
  });

function ctx(client: MacClient, policy: SecurityPolicy, approve = true): ToolContext {
  const confirm = {
    confirm: async () => (approve ? { approved: true } : { approved: false, reason: "declined" }),
  } as unknown as Confirmer;
  return { client, policy, confirm, guard: {} as GuardClient };
}

const tool = (name: string): ToolDef => fileTools.find((t) => t.name === name)!;
const call = (name: string, args: Record<string, unknown>, c: ToolContext) => tool(name).handler(args, c);
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((b) => b.text ?? "").join("");

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "mcp-macos-files-")));
  allowed = path.join(base, "allowed");
  outside = path.join(base, "outside");
  await mkdir(allowed);
  await mkdir(outside);
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true }).catch(() => {});
});

describe("parsers", () => {
  it("parseMdfind drops blank lines", () => {
    expect(parseMdfind("/a/one.txt\n/a/two.txt\n\n")).toEqual(["/a/one.txt", "/a/two.txt"]);
  });

  it("parseMdls reads strings, null, dates and lists", () => {
    const out = [
      'kMDItemContentType    = "public.jpeg"',
      'kMDItemKind           = "JPEG image"',
      "kMDItemLastUsedDate   = (null)",
      "kMDItemWhereFroms     = (",
      '    "https://example.com/a.jpg",',
      '    "https://example.com/"',
      ")",
      "kMDItemFSSize         = 2048",
      'kMDItemDisplayName    = "say \\"hi\\".txt"',
    ].join("\n");
    expect(parseMdls(out)).toEqual({
      kMDItemContentType: "public.jpeg",
      kMDItemKind: "JPEG image",
      kMDItemLastUsedDate: null,
      kMDItemWhereFroms: ["https://example.com/a.jpg", "https://example.com/"],
      kMDItemFSSize: "2048",
      kMDItemDisplayName: 'say "hi".txt',
    });
  });

  it("parseMdls tolerates empty output", () => {
    expect(parseMdls("")).toEqual({});
  });
});

describe("searchFiles", () => {
  it("passes the query as one argv element, after -onlyin and -name", async () => {
    const c = new FakeClient(() => ({ stdout: "/x/a\n/x/b\n", stderr: "locale noise" }));
    const q = 'kind:image; rm -rf "$HOME"';
    expect(await searchFiles(c, { query: q, nameOnly: true, scope: "/x" })).toEqual(["/x/a", "/x/b"]);
    expect(c.calls).toEqual([{ command: "mdfind", args: ["-onlyin", "/x", "-name", q] }]);
  });

  it("refuses a content query that looks like an option", async () => {
    await expect(searchFiles(new FakeClient(), { query: "-literal", nameOnly: false })).rejects.toThrow(MacError);
  });

  it("reports a non-zero exit", async () => {
    const c = new FakeClient(() => ({ code: 1, stderr: "bad query" }));
    await expect(searchFiles(c, { query: "x", nameOnly: false })).rejects.toThrow("mdfind failed: bad query");
  });
});

describe("filesystem helpers", () => {
  it("createDirectory is idempotent for a directory and refuses a file", async () => {
    const dir = path.join(allowed, "a", "b");
    expect(await createDirectory(dir)).toEqual({ created: true });
    expect(await createDirectory(dir)).toEqual({ created: false });
    const f = path.join(allowed, "file.txt");
    await writeFile(f, "x");
    await expect(createDirectory(f)).rejects.toThrow("not a directory");
  });

  it("movePath moves a file and a folder, and never overwrites", async () => {
    const src = path.join(allowed, "m-src.txt");
    const dst = path.join(allowed, "m-dst.txt");
    await writeFile(src, "one");
    await movePath(src, dst);
    expect(await readFile(dst, "utf8")).toBe("one");
    await expect(readFile(src)).rejects.toThrow();

    const other = path.join(allowed, "m-other.txt");
    await writeFile(other, "keep");
    await expect(movePath(dst, other)).rejects.toThrow("already exists");
    expect(await readFile(other, "utf8")).toBe("keep");
    expect(await readFile(dst, "utf8")).toBe("one");

    const d1 = path.join(allowed, "m-dir");
    await mkdir(d1);
    await writeFile(path.join(d1, "in.txt"), "in");
    await movePath(d1, path.join(allowed, "m-dir2"));
    expect(await readFile(path.join(allowed, "m-dir2", "in.txt"), "utf8")).toBe("in");
  });

  it("refuses a destination that is a dangling symlink, a missing folder, or inside the source", async () => {
    const src = path.join(allowed, "x-src.txt");
    await writeFile(src, "s");
    const dangling = path.join(allowed, "dangling");
    await symlink(path.join(outside, "nowhere"), dangling);
    await expect(movePath(src, dangling)).rejects.toThrow("already exists");
    await expect(copyPath(src, dangling)).rejects.toThrow("already exists");
    await expect(movePath(src, path.join(allowed, "no-such", "f"))).rejects.toThrow("does not exist");
    const dir = path.join(allowed, "x-dir");
    await mkdir(dir);
    await expect(movePath(dir, path.join(dir, "inner"))).rejects.toThrow("inside itself");
    expect(await readlink(dangling)).toBe(path.join(outside, "nowhere"));
  });

  it("copyPath copies recursively and never overwrites", async () => {
    const dir = path.join(allowed, "c-dir");
    await mkdir(dir);
    await writeFile(path.join(dir, "f.txt"), "data");
    const copy = path.join(allowed, "c-copy");
    await copyPath(dir, copy);
    expect(await readFile(path.join(copy, "f.txt"), "utf8")).toBe("data");
    await expect(copyPath(dir, copy)).rejects.toThrow("already exists");
  });

  it("readFileBase64 caps the read, flags truncation and refuses a directory", async () => {
    const f = path.join(allowed, "bin.png");
    await writeFile(f, Buffer.from([1, 2, 3, 4, 5]));
    expect(await readFileBase64(f, 3)).toEqual({
      path: f,
      bytes: 5,
      truncated: true,
      mimeType: "image/png",
      base64: Buffer.from([1, 2, 3]).toString("base64"),
    });
    await expect(readFileBase64(allowed, 10)).rejects.toThrow("is a directory");
  });

  it("quickLook starts qlmanage detached with the path as argv", async () => {
    const f = path.join(allowed, "ql.txt");
    await writeFile(f, "q");
    const seen: unknown[] = [];
    const fake = ((cmd: string, args: string[], opts: unknown) => {
      seen.push([cmd, args, opts]);
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }) as never;
    await quickLook(f, fake);
    expect(seen).toEqual([["qlmanage", ["-p", f], { detached: true, stdio: "ignore" }]]);
  });
});

describe("tool declarations", () => {
  it("declares the intended capabilities", () => {
    const caps = Object.fromEntries(fileTools.map((t) => [t.name, t.capability]));
    expect(caps).toEqual({
      search_files: "read",
      file_info: "read",
      read_file_base64: "read",
      get_finder_selection: "read",
      create_directory: "write",
      move_path: "write",
      copy_path: "write",
      reveal_in_finder: "write",
      quick_look: "write",
      empty_trash: "admin",
    });
    expect(tool("empty_trash").destructive).toBe(true);
  });
});

describe("tools: path allowlist", () => {
  const secret = () => path.join(outside, "secret.txt");

  it("refuses paths outside the allowlist, including through a symlink", async () => {
    await writeFile(secret(), "s");
    const link = path.join(allowed, "leak");
    await symlink(outside, link);
    const c = ctx(new FakeClient(), makePolicy());
    for (const [name, args] of [
      ["file_info", { path: secret() }],
      ["file_info", { path: path.join(link, "secret.txt") }],
      ["read_file_base64", { path: path.join(link, "secret.txt") }],
      ["search_files", { query: "x", in: link }],
      ["create_directory", { path: path.join(link, "d") }],
      ["move_path", { from: secret(), to: path.join(allowed, "taken.txt") }],
      ["move_path", { from: path.join(allowed, "x-src.txt"), to: path.join(link, "taken.txt") }],
      ["copy_path", { from: secret(), to: path.join(allowed, "stolen.txt") }],
      ["copy_path", { from: path.join(allowed, "x-src.txt"), to: path.join(link, "planted.txt") }],
      ["reveal_in_finder", { path: secret() }],
      ["quick_look", { path: secret() }],
    ] as const) {
      await expect(call(name, { ...args }, c), `${name} ${JSON.stringify(args)}`).rejects.toThrow(PolicyError);
    }
    expect(await readFile(secret(), "utf8")).toBe("s");
  });

  it("refuses to mutate a protected path but allows copying out of it", async () => {
    const prot = path.join(allowed, "prot");
    await mkdir(prot);
    await writeFile(path.join(prot, "p.txt"), "p");
    const c = ctx(new FakeClient(), makePolicy({ protectedPaths: [prot] }));
    await expect(call("move_path", { from: path.join(prot, "p.txt"), to: path.join(allowed, "p2.txt") }, c)).rejects.toThrow(
      "protected",
    );
    await expect(call("create_directory", { path: path.join(prot, "n") }, c)).rejects.toThrow("protected");
    await call("copy_path", { from: path.join(prot, "p.txt"), to: path.join(allowed, "p-copy.txt") }, c);
    expect(await readFile(path.join(allowed, "p-copy.txt"), "utf8")).toBe("p");
  });

  it("file_info reports a symlink as a link", async () => {
    const target = path.join(allowed, "t.txt");
    await writeFile(target, "t");
    const link = path.join(allowed, "t-link");
    await symlink(target, link);
    const r = JSON.parse(text(await call("file_info", { path: link }, ctx(new FakeClient(() => ({ code: 1 })), makePolicy())) as never));
    expect(r).toMatchObject({ path: link, type: "symlink", symlinkTarget: target, realPath: target });
  });
});

describe("tools: dry-run, search and selection", () => {
  it("write tools do nothing under dry-run", async () => {
    const c = ctx(new FakeClient(), makePolicy({ dryRun: true }));
    const dir = path.join(allowed, "dry-dir");
    const src = path.join(allowed, "dry-src.txt");
    await writeFile(src, "d");
    for (const [name, args] of [
      ["create_directory", { path: dir }],
      ["move_path", { from: src, to: path.join(allowed, "dry-dst.txt") }],
      ["copy_path", { from: src, to: path.join(allowed, "dry-dst.txt") }],
      ["reveal_in_finder", { path: src }],
      ["quick_look", { path: src }],
    ] as const) {
      expect(text((await call(name, { ...args }, c)) as never), name).toMatch(/^\[dry-run\]/);
    }
    await expect(readFile(dir)).rejects.toThrow();
    await expect(readFile(path.join(allowed, "dry-dst.txt"))).rejects.toThrow();
    expect((c.client as FakeClient).calls).toEqual([]);
  });

  it("search_files filters by allowlist before applying the limit", async () => {
    const hits = [`${outside}/o1`, `${outside}/o2`, `${allowed}/a1`, `${allowed}/a2`, `${allowed}/a3`];
    const c = ctx(new FakeClient(() => ({ stdout: `${hits.join("\n")}\n` })), makePolicy());
    const r = JSON.parse(text((await call("search_files", { query: "x", limit: 2 }, c)) as never));
    expect(r).toEqual({ count: 2, truncated: true, paths: [`${allowed}/a1`, `${allowed}/a2`] });
  });

  it("get_finder_selection drops paths outside the allowlist", async () => {
    const client = new FakeClient();
    client.osaArgv = async () => `${allowed}/s1\n${outside}/s2\n`;
    const r = JSON.parse(text((await call("get_finder_selection", {}, ctx(client, makePolicy()))) as never));
    expect(r.paths).toEqual([`${allowed}/s1`]);
  });

  it("reveal_in_finder runs open -R with the canonical path", async () => {
    const f = path.join(allowed, "reveal.txt");
    await writeFile(f, "r");
    const client = new FakeClient();
    await call("reveal_in_finder", { path: f }, ctx(client, makePolicy()));
    expect(client.calls).toEqual([{ command: "open", args: ["-R", f] }]);
  });
});

describe("empty_trash", () => {
  it("is refused without MACOS_ALLOW_DELETE or outside admin mode", async () => {
    const client = new FakeClient();
    await expect(call("empty_trash", {}, ctx(client, makePolicy({ allowDelete: false })))).rejects.toThrow(PolicyError);
    await expect(call("empty_trash", {}, ctx(client, makePolicy({ mode: "read-write" })))).rejects.toThrow(PolicyError);
  });

  it("honours dry-run, a refusal, and runs a fixed script after a typed confirmation", async () => {
    const scripts: string[][] = [];
    const client = new FakeClient();
    client.osaArgv = async (lines) => {
      scripts.push(lines);
      return "";
    };
    expect(text((await call("empty_trash", {}, ctx(client, makePolicy({ dryRun: true })))) as never)).toMatch(/^\[dry-run\]/);
    expect(text((await call("empty_trash", {}, ctx(client, makePolicy(), false))) as never)).toMatch(/cancelled — declined/);
    expect(scripts).toEqual([]);

    let request: unknown;
    const c = ctx(client, makePolicy());
    c.confirm = { confirm: async (req: unknown) => ((request = req), { approved: true }) } as unknown as Confirmer;
    await call("empty_trash", {}, c);
    expect(request).toMatchObject({ target: "Trash", typed: true });
    expect(scripts).toEqual([['tell application "Finder" to empty trash']]);
  });
});
