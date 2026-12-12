import path from "node:path";
import { z } from "zod";
import { canonicalize, resolvePath } from "../config.js";
import {
  IMAGE_MIME_TYPES,
  copyPath,
  createDirectory,
  emptyTrash,
  fileStat,
  finderSelection,
  movePath,
  quickLook,
  readFileBase64,
  revealInFinder,
  searchFiles,
  spotlightInfo,
  trashItemCount,
} from "../mac/files.js";
import { MacError } from "../mac/client.js";
import type { ToolDef } from "./types.js";
import { imageResult, jsonResult, textResult } from "./types.js";

/** Hard ceiling for `read_file_base64`: the bytes travel back as base64 inside one JSON message. */
const MAX_BASE64_BYTES = 5_000_000;

/** `canonicalize` for a path whose parent may not exist: say so instead of leaking a raw ENOENT. */
async function canonical(input: string): Promise<string> {
  try {
    return await canonicalize(resolvePath(input));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new MacError(`The folder containing '${resolvePath(input)}' does not exist.`);
    }
    throw e;
  }
}

/**
 * File tools: Spotlight search, file metadata, binary reads, Finder integration, and non-destructive
 * move / copy / create-directory. Paths are canonicalized (symlinks resolved) before the allowlist and
 * protected-path checks, and nothing here ever overwrites an existing item. Emptying the Trash is the
 * one irreversible tool: it needs admin mode, MACOS_ALLOW_DELETE and a typed human confirmation.
 */
export const fileTools: ToolDef[] = [
  {
    name: "search_files",
    capability: "read",
    config: {
      title: "Search files (Spotlight)",
      description:
        "Search with Spotlight (mdfind) by content/metadata query, or by file name with nameOnly. Results outside " +
        "the path allowlist are dropped; set `in` to search one folder.",
      inputSchema: {
        query: z.string().min(1).describe("Spotlight query text, or a file name when nameOnly is true."),
        nameOnly: z.boolean().default(false).describe("Match file names only (mdfind -name)."),
        in: z.string().optional().describe("Limit the search to this folder (supports ~)."),
        limit: z.number().int().min(1).max(500).default(50).describe("Maximum results (1–500)."),
      },
    },
    handler: async (args, { client, policy }) => {
      const limit = (args.limit as number | undefined) ?? 50;
      const scope = args.in ? await canonical(args.in as string) : undefined;
      policy.guard({ tool: "search_files", capability: "read", path: scope });
      const hits = await searchFiles(client, {
        query: args.query as string,
        nameOnly: (args.nameOnly as boolean | undefined) ?? false,
        scope,
      });
      // Filter first, then cap: otherwise hits outside the allowlist would eat the limit.
      const allowed = hits.filter((p) => policy.isPathAllowed(p));
      return jsonResult({ count: Math.min(allowed.length, limit), truncated: allowed.length > limit, paths: allowed.slice(0, limit) });
    },
  },
  {
    name: "file_info",
    capability: "read",
    config: {
      title: "File info",
      description:
        "Type, size, created/modified dates, permissions and symlink target of a path, plus Spotlight metadata " +
        "(kind, content type, last used, download origin) when available. Honours the path allowlist.",
      inputSchema: { path: z.string().min(1).describe("File or folder path (supports ~ for home).") },
    },
    handler: async (args, { client, policy }) => {
      const abs = await canonical(args.path as string);
      policy.guard({ tool: "file_info", capability: "read", path: abs });
      // The path itself (parent resolved, final symlink kept) is stat'ed so a link is reported as a link;
      // it is guarded too, as is the real target `abs`.
      const lexical = resolvePath(args.path as string);
      const linkPath = path.join(await canonical(path.dirname(lexical)), path.basename(lexical));
      policy.guard({ tool: "file_info", capability: "read", path: linkPath });
      const info = await fileStat(linkPath);
      return jsonResult({ ...info, realPath: abs, spotlight: await spotlightInfo(client, abs) });
    },
  },
  {
    name: "read_file_base64",
    capability: "read",
    config: {
      title: "Read a binary file",
      description:
        "Read a binary file (image, PDF, …) as base64, capped at maxBytes. PNG/JPEG/GIF/WebP come back as an " +
        "image the model can see. Honours the path allowlist.",
      inputSchema: {
        path: z.string().min(1).describe("File path (supports ~ for home)."),
        maxBytes: z
          .number()
          .int()
          .min(1)
          .max(MAX_BASE64_BYTES)
          .default(1_000_000)
          .describe(`Maximum bytes to read (default 1000000, max ${MAX_BASE64_BYTES}).`),
      },
    },
    handler: async (args, { policy }) => {
      const abs = await canonical(args.path as string);
      policy.guard({ tool: "read_file_base64", capability: "read", path: abs });
      const file = await readFileBase64(abs, (args.maxBytes as number | undefined) ?? 1_000_000);
      if (IMAGE_MIME_TYPES.has(file.mimeType)) {
        // A cut-off image is not decodable, so refuse rather than hand back garbage.
        if (file.truncated) {
          throw new MacError(`'${abs}' is ${file.bytes} bytes, more than maxBytes; raise maxBytes (max ${MAX_BASE64_BYTES}).`);
        }
        return imageResult(file.base64, file.mimeType, `${abs} (${file.bytes} bytes)`);
      }
      return jsonResult(file);
    },
  },
  {
    name: "get_finder_selection",
    capability: "read",
    config: {
      title: "Finder selection",
      description:
        "Paths currently selected in Finder (needs Automation permission for Finder). Paths outside the path " +
        "allowlist are dropped.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "get_finder_selection", capability: "read" });
      const selected: string[] = [];
      for (const p of await finderSelection(client)) {
        const real = await canonicalize(p).catch(() => p);
        if (policy.isPathAllowed(real)) selected.push(real);
      }
      return jsonResult({ count: selected.length, paths: selected });
    },
  },
  {
    name: "create_directory",
    capability: "write",
    config: {
      title: "Create a directory",
      description:
        "Create a folder, including missing parents. Fine if the folder already exists; an error if a file is there. " +
        "Honours the path allowlist and refuses protected paths.",
      inputSchema: { path: z.string().min(1).describe("Folder path (supports ~ for home).") },
    },
    handler: async (args, { policy }) => {
      const abs = await canonical(args.path as string);
      const { dryRun } = policy.guard({ tool: "create_directory", capability: "write", path: abs, pathMutation: true });
      if (dryRun) return textResult(`[dry-run] Would create the folder ${abs}.`);
      return jsonResult({ path: abs, ...(await createDirectory(abs)) });
    },
  },
  {
    name: "move_path",
    capability: "write",
    config: {
      title: "Move or rename a path",
      description:
        "Move a file or folder to a new path; to rename, keep the same folder and change the name. Never overwrites: " +
        "refuses if the destination exists. Symlinks are resolved first. Source and destination must both pass the " +
        "path allowlist and not be protected; across volumes use copy_path then delete_path.",
      inputSchema: {
        from: z.string().min(1).describe("Existing path (supports ~)."),
        to: z.string().min(1).describe("New path, which must not exist; its folder must (supports ~)."),
      },
    },
    handler: async (args, { policy }) => {
      const from = await canonical(args.from as string);
      const to = await canonical(args.to as string);
      // The source is mutated too (it disappears), so both ends are guarded as mutations.
      policy.guard({ tool: "move_path", capability: "write", path: from, pathMutation: true });
      const { dryRun } = policy.guard({ tool: "move_path", capability: "write", path: to, pathMutation: true });
      if (dryRun) return textResult(`[dry-run] Would move ${from} to ${to}.`);
      await movePath(from, to);
      return jsonResult({ moved: true, from, to });
    },
  },
  {
    name: "copy_path",
    capability: "write",
    config: {
      title: "Copy a path",
      description:
        "Copy a file or folder (recursively) to a new path. Never overwrites: refuses if the destination exists. " +
        "Symlinks inside a folder are copied as links. Both paths must pass the path allowlist; the destination " +
        "must not be protected.",
      inputSchema: {
        from: z.string().min(1).describe("Existing path (supports ~)."),
        to: z.string().min(1).describe("New path, which must not exist; its folder must (supports ~)."),
      },
    },
    handler: async (args, { policy }) => {
      const from = await canonical(args.from as string);
      const to = await canonical(args.to as string);
      policy.guard({ tool: "copy_path", capability: "write", path: from });
      const { dryRun } = policy.guard({ tool: "copy_path", capability: "write", path: to, pathMutation: true });
      if (dryRun) return textResult(`[dry-run] Would copy ${from} to ${to}.`);
      await copyPath(from, to);
      return jsonResult({ copied: true, from, to });
    },
  },
  {
    name: "reveal_in_finder",
    capability: "write",
    config: {
      title: "Reveal in Finder",
      description: "Show a file or folder selected in a Finder window (open -R). Honours the path allowlist.",
      inputSchema: { path: z.string().min(1).describe("Path to reveal (supports ~).") },
    },
    handler: async (args, { client, policy }) => {
      const abs = await canonical(args.path as string);
      const { dryRun } = policy.guard({ tool: "reveal_in_finder", capability: "write", path: abs });
      if (dryRun) return textResult(`[dry-run] Would reveal ${abs} in Finder.`);
      await revealInFinder(client, abs);
      return jsonResult({ revealed: abs });
    },
  },
  {
    name: "quick_look",
    capability: "write",
    config: {
      title: "Quick Look preview",
      description:
        "Open a Quick Look preview panel for a file on screen (qlmanage -p); the call returns right away. " +
        "Honours the path allowlist.",
      inputSchema: { path: z.string().min(1).describe("File path (supports ~).") },
    },
    handler: async (args, { policy }) => {
      const abs = await canonical(args.path as string);
      const { dryRun } = policy.guard({ tool: "quick_look", capability: "write", path: abs });
      if (dryRun) return textResult(`[dry-run] Would open a Quick Look preview of ${abs}.`);
      await quickLook(abs);
      return jsonResult({ previewing: abs });
    },
  },
  {
    name: "empty_trash",
    capability: "admin",
    destructive: true,
    config: {
      title: "Empty the Trash",
      description:
        "Permanently delete everything in the Trash via Finder. Irreversible. Requires admin mode AND " +
        "MACOS_ALLOW_DELETE=true, and the human must type the confirmation.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy, confirm }) => {
      const { dryRun } = policy.guard({
        tool: "empty_trash",
        capability: "admin",
        requiresDelete: true,
        destructive: true,
      });
      if (dryRun) return textResult("[dry-run] Would empty the Trash.");
      const items = await trashItemCount();
      const ok = await confirm.confirm({
        action: "permanently empty the Trash",
        target: "Trash",
        typed: true,
        details: { items: items ?? "unknown (the Trash could not be read)" },
      });
      if (!ok.approved) return textResult(`Empty Trash cancelled — ${ok.reason}.`);
      await emptyTrash(client);
      return jsonResult({ emptied: true, items });
    },
  },
];
