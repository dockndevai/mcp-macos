import { spawn } from "node:child_process";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isUnder } from "../security.js";
import { MacError, type MacClient } from "./client.js";

/** Largest `mdfind` output read back (the client default is smaller than a broad Spotlight query can print). */
const MDFIND_MAX_BYTES = 8_000_000;

// ---- Spotlight ----

/** One path per line; blank lines dropped. */
export function parseMdfind(stdout: string): string[] {
  return stdout.split("\n").filter((l) => l.length > 0);
}

/**
 * Spotlight search through `mdfind` (no shell; the query is a single argv element).
 *
 * Returns every hit, unfiltered: the caller applies the path allowlist and the limit. `scope` is an
 * absolute, already guarded folder passed as `-onlyin`.
 */
export async function searchFiles(
  client: MacClient,
  opts: { query: string; nameOnly: boolean; scope?: string },
): Promise<string[]> {
  // mdfind has no `--`: a query that looks like an option would be read as one, so it is refused.
  if (!opts.nameOnly && opts.query.trim().startsWith("-")) {
    throw new MacError("A Spotlight query cannot start with '-'. Quote the term or use nameOnly.");
  }
  const args = [...(opts.scope ? ["-onlyin", opts.scope] : []), ...(opts.nameOnly ? ["-name"] : []), opts.query];
  const r = await client.run("mdfind", args, { timeoutMs: 30_000, maxBytes: MDFIND_MAX_BYTES });
  if (r.timedOut) throw new MacError("mdfind timed out; narrow the query or set `in`.");
  // mdfind prints locale-loading noise on stderr even on success, so stderr only matters on failure.
  if (r.code !== 0) throw new MacError(`mdfind failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  const lines = parseMdfind(r.stdout);
  // A full buffer was cut mid-line: drop the last, possibly partial, path.
  if (r.stdout.length >= MDFIND_MAX_BYTES) lines.pop();
  return lines;
}

export type MdlsValue = string | string[] | null;

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, "$1").replace(/\\n/g, "\n");
  }
  return s;
}

/** Parse `mdls` output: `key = value`, `key = (null)`, or `key = (` … `)` with one quoted item per line. */
export function parseMdls(stdout: string): Record<string, MdlsValue> {
  const out: Record<string, MdlsValue> = {};
  const lines = stdout.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\w+)\s*=\s*(.*)$/);
    if (!m) continue;
    const [, key, value] = m;
    if (value.trim() === "(") {
      const items: string[] = [];
      for (i++; i < lines.length && lines[i].trim() !== ")"; i++) {
        items.push(unquote(lines[i].trim().replace(/,$/, "")));
      }
      out[key] = items;
    } else {
      out[key] = value.trim() === "(null)" ? null : unquote(value);
    }
  }
  return out;
}

const MDLS_KEYS = ["kMDItemKind", "kMDItemContentType", "kMDItemLastUsedDate", "kMDItemWhereFroms"];

/** Spotlight metadata for a path, or `undefined` when it is not available (not indexed, no `mdls`). */
export async function spotlightInfo(client: MacClient, abs: string): Promise<Record<string, MdlsValue> | undefined> {
  const r = await client.run("mdls", [...MDLS_KEYS.flatMap((k) => ["-name", k]), abs], { timeoutMs: 10_000 }).catch(() => null);
  if (!r || r.code !== 0) return undefined;
  const info = parseMdls(r.stdout);
  return Object.keys(info).length > 0 ? info : undefined;
}

// ---- file info / binary read ----

export interface FileInfo {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  bytes: number;
  created: string;
  modified: string;
  mode: string;
  symlinkTarget?: string;
}

/** `lstat` data for `linkPath` (the path itself, not what a final symlink points to). */
export async function fileStat(linkPath: string): Promise<FileInfo> {
  let st;
  try {
    st = await fs.lstat(linkPath);
  } catch (e) {
    throw new MacError(`Cannot stat '${linkPath}': ${(e as Error).message}`);
  }
  const type = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";
  return {
    path: linkPath,
    type,
    bytes: st.size,
    created: st.birthtime.toISOString(),
    modified: st.mtime.toISOString(),
    mode: (st.mode & 0o7777).toString(8).padStart(4, "0"),
    ...(type === "symlink" ? { symlinkTarget: await fs.readlink(linkPath) } : {}),
  };
}

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".heic": "image/heic",
  ".tiff": "image/tiff",
  ".zip": "application/zip",
  ".json": "application/json",
  ".txt": "text/plain",
};

export const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function mimeTypeFor(file: string): string {
  return MIME_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** Read up to `maxBytes` of a regular file as base64. `abs` is already canonical and guarded. */
export async function readFileBase64(
  abs: string,
  maxBytes: number,
): Promise<{ path: string; bytes: number; truncated: boolean; mimeType: string; base64: string }> {
  let fh;
  try {
    // O_NOFOLLOW: a symlink swapped in after the path was guarded is refused instead of followed.
    fh = await fs.open(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (e) {
    throw new MacError(`Cannot read '${abs}': ${(e as Error).message}`);
  }
  try {
    // Stat the open handle (not the path again) so there is no time-of-check/time-of-use gap.
    const stat = await fh.stat();
    if (stat.isDirectory()) throw new MacError(`'${abs}' is a directory; use list_directory.`);
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    return { path: abs, bytes: stat.size, truncated: stat.size > len, mimeType: mimeTypeFor(abs), base64: buf.toString("base64") };
  } finally {
    await fh.close();
  }
}

// ---- Finder ----

/** Selected items in the front Finder window, as POSIX paths. */
export async function finderSelection(client: MacClient): Promise<string[]> {
  const out = await client.osaArgv(
    [
      'tell application "Finder"',
      "set paths to {}",
      "repeat with f in (get selection as alias list)",
      "set end of paths to POSIX path of f",
      "end repeat",
      "set AppleScript's text item delimiters to linefeed",
      "return paths as text",
      "end tell",
    ],
    [],
    15_000,
  );
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

export async function revealInFinder(client: MacClient, abs: string): Promise<void> {
  if (!(await pathPresent(abs))) throw new MacError(`'${abs}' does not exist.`);
  const r = await client.run("open", ["-R", abs]);
  if (r.code !== 0) throw new MacError(`open -R failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

/**
 * Start a Quick Look preview (`qlmanage -p`) detached, so the call returns while the panel stays on screen.
 * `spawnFn` is injectable for tests.
 */
export async function quickLook(abs: string, spawnFn: typeof spawn = spawn): Promise<void> {
  if (!(await pathPresent(abs))) throw new MacError(`'${abs}' does not exist.`);
  await new Promise<void>((resolve, reject) => {
    const child = spawnFn("qlmanage", ["-p", abs], { detached: true, stdio: "ignore" });
    child.once("error", (e) => reject(new MacError(`qlmanage failed: ${e.message}`)));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** Number of items in `~/.Trash`, or `undefined` when it cannot be read (e.g. no Full Disk Access). */
export async function trashItemCount(): Promise<number | undefined> {
  try {
    return (await fs.readdir(path.join(os.homedir(), ".Trash"))).filter((n) => n !== ".DS_Store").length;
  } catch {
    return undefined;
  }
}

export async function emptyTrash(client: MacClient): Promise<void> {
  await client.osaArgv(['tell application "Finder" to empty trash'], [], 120_000);
}

// ---- create / move / copy ----

async function pathPresent(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Create a directory (and missing parents). Fine if a directory is already there; an error if anything else is. */
export async function createDirectory(abs: string): Promise<{ created: boolean }> {
  try {
    const st = await fs.lstat(abs);
    if (st.isDirectory()) return { created: false };
    throw new MacError(`'${abs}' already exists and is not a directory.`);
  } catch (e) {
    if (e instanceof MacError) throw e;
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await fs.mkdir(abs, { recursive: true });
  return { created: true };
}

/**
 * Checks shared by move and copy. `from` and `to` are canonical and guarded. Never overwrites: anything at
 * `to` — a file, a directory, or a dangling symlink (lstat sees it, access would not) — is refused.
 */
async function checkTransfer(from: string, to: string): Promise<void> {
  if (!(await pathPresent(from))) throw new MacError(`'${from}' does not exist.`);
  if (isUnder(to, from)) throw new MacError(`Cannot place '${from}' inside itself ('${to}').`);
  if (await pathPresent(to)) {
    throw new MacError(`'${to}' already exists; nothing was changed. Overwriting is not supported — choose another name.`);
  }
  if (!(await fs.stat(path.dirname(to)).then((s) => s.isDirectory(), () => false))) {
    throw new MacError(`The folder '${path.dirname(to)}' does not exist; create it first with create_directory.`);
  }
}

function crossVolume(from: string, to: string): MacError {
  return new MacError(
    `'${from}' and '${to}' are on different volumes. Use copy_path, then delete_path on the original.`,
  );
}

/**
 * Move or rename `from` to `to` without overwriting. A regular file is moved with link + unlink, so the
 * kernel itself refuses (EEXIST) if something appears at `to` after the check; a directory uses rename,
 * which can replace only an EMPTY directory that appeared in that window (rename(2) cannot be made exclusive).
 */
export async function movePath(from: string, to: string): Promise<void> {
  await checkTransfer(from, to);
  const regular = (await fs.lstat(from)).isFile();
  try {
    if (regular) {
      await fs.link(from, to);
      try {
        await fs.unlink(from);
      } catch (e) {
        await fs.unlink(to).catch(() => {});
        throw e;
      }
    } else {
      await fs.rename(from, to);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EXDEV") throw crossVolume(from, to);
    if (code === "EEXIST" || code === "ENOTEMPTY") throw new MacError(`'${to}' appeared while moving; nothing was overwritten.`);
    throw e;
  }
}

/** Copy `from` to `to` without overwriting; symbolic links inside a folder are copied as links, not followed. */
export async function copyPath(from: string, to: string): Promise<void> {
  await checkTransfer(from, to);
  try {
    await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false, dereference: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_FS_CP_EEXIST") {
      throw new MacError(`'${to}' appeared while copying; nothing was overwritten.`);
    }
    throw e;
  }
}
