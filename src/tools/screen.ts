import { z } from "zod";
import { canonicalize, resolvePath } from "../config.js";
import {
  capturePng,
  clipboardInfo,
  drag,
  frontWindowBounds,
  getClipboardImage,
  inspectUi,
  listDisplays,
  pressElement,
  scroll,
  setClipboardImage,
} from "../mac/screen.js";
import { MacError } from "../mac/client.js";
import type { ToolDef } from "./types.js";
import { imageResult, jsonResult, textResult } from "./types.js";

const maxWidthField = z
  .number()
  .int()
  .min(100)
  .max(4000)
  .optional()
  .describe("Downsize the image to at most this many pixels wide (never enlarges). Smaller images cost fewer tokens.");

const appField = z.string().min(1).optional().describe("App (process) name, e.g. 'Safari'. Default: the frontmost app.");

/**
 * Screen and UI tools. Capturing and inspecting are read tools (Screen Recording / Accessibility
 * permission); putting an image on the clipboard is a write; pressing an element, dragging and scrolling
 * inject GUI input, so they are admin tools that need MACOS_ALLOW_INPUT like `click`.
 */
export const screenTools: ToolDef[] = [
  {
    name: "screenshot_region",
    capability: "read",
    config: {
      title: "Screenshot of a region or display",
      description:
        "Capture a rectangle (x, y, width, height in screen points) or one display (1-based, see list_displays) " +
        "as a PNG; with neither, every display. Needs Screen Recording permission for the host process.",
      inputSchema: {
        x: z.number().int().optional().describe("Left edge in screen points."),
        y: z.number().int().optional().describe("Top edge in screen points."),
        width: z.number().int().positive().optional().describe("Width in screen points."),
        height: z.number().int().positive().optional().describe("Height in screen points."),
        display: z.number().int().min(1).max(16).optional().describe("Capture this display instead (1 = main)."),
        maxWidth: maxWidthField,
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "screenshot_region", capability: "read" });
      const { x, y, width, height } = args as Record<string, number | undefined>;
      const given = [x, y, width, height].filter((n) => n !== undefined).length;
      if (given !== 0 && given !== 4) throw new MacError("A rectangle needs all of x, y, width and height.");
      const rect = given === 4 ? { x: x!, y: y!, width: width!, height: height! } : undefined;
      const data = await capturePng(client, { rect, display: args.display as number | undefined }, args.maxWidth as number | undefined);
      return imageResult(data, "image/png", "Screen capture:");
    },
  },
  {
    name: "screenshot_window",
    capability: "read",
    config: {
      title: "Screenshot of an app window",
      description:
        "Capture the front window of an app (default: the frontmost app) as a PNG. Needs Screen Recording and " +
        "Accessibility permission for the host process.",
      inputSchema: { app: appField, maxWidth: maxWidthField },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "screenshot_window", capability: "read" });
      const rect = await frontWindowBounds(client, args.app as string | undefined);
      const data = await capturePng(client, { rect }, args.maxWidth as number | undefined);
      return imageResult(data, "image/png", "Window capture:");
    },
  },
  {
    name: "list_displays",
    capability: "read",
    config: {
      title: "List displays",
      description:
        "List the attached displays with their size in screen points (the unit click and screenshot_region " +
        "use), pixel size, scale and which is the main one.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "list_displays", capability: "read" });
      return jsonResult(await listDisplays(client));
    },
  },
  {
    name: "inspect_ui",
    capability: "read",
    config: {
      title: "Inspect an app's UI",
      description:
        "Return the accessibility tree of an app's front window: role, subrole, title, description, value, " +
        "enabled, position and size of each element, so you can find what to click without guessing pixels. " +
        "Needs Accessibility permission for the host process.",
      inputSchema: {
        app: appField,
        maxDepth: z.number().int().min(1).max(8).default(4).describe("How many levels below the window to descend (default 4)."),
        limit: z.number().int().min(1).max(1000).default(200).describe("Max elements to return (default 200)."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "inspect_ui", capability: "read" });
      return jsonResult(
        await inspectUi(client, {
          app: args.app as string | undefined,
          maxDepth: (args.maxDepth as number | undefined) ?? 4,
          limit: (args.limit as number | undefined) ?? 200,
        }),
      );
    },
  },
  {
    name: "clipboard_info",
    capability: "read",
    config: {
      title: "Clipboard data types",
      description:
        "List the data types on the clipboard and their sizes (text, image, files …), so you know whether it " +
        "holds an image or files rather than text.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "clipboard_info", capability: "read" });
      return jsonResult(await clipboardInfo(client));
    },
  },
  {
    name: "get_clipboard_image",
    capability: "read",
    config: {
      title: "Read an image from the clipboard",
      description: "Return the image on the clipboard as a PNG. Fails when the clipboard holds no image.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "get_clipboard_image", capability: "read" });
      return imageResult(await getClipboardImage(client), "image/png", "Clipboard image:");
    },
  },
  {
    name: "set_clipboard_image",
    capability: "write",
    config: {
      title: "Put an image on the clipboard",
      description: "Replace the clipboard contents with an image file (png, jpg or tiff). Honours the path allowlist.",
      inputSchema: { path: z.string().min(1).describe("Image file path (supports ~).") },
    },
    handler: async (args, { client, policy }) => {
      const abs = await canonicalize(resolvePath(args.path as string));
      const { dryRun } = policy.guard({ tool: "set_clipboard_image", capability: "write", path: abs });
      if (dryRun) return textResult(`[dry-run] Would put ${abs} on the clipboard.`);
      await setClipboardImage(client, abs);
      return jsonResult({ ok: true, path: abs });
    },
  },
  {
    name: "click_element",
    capability: "admin",
    destructive: false,
    config: {
      title: "Press a UI element",
      description:
        "Press a button, menu item or other element of an app's front window, found by its exact title or " +
        "description (see inspect_ui). Fails with the candidates when none or several match. Requires admin mode " +
        "AND MACOS_ALLOW_INPUT=true, plus Accessibility permission.",
      inputSchema: {
        label: z.string().min(1).describe("Exact title or description of the element."),
        role: z.string().min(1).optional().describe("Accessibility role to match, e.g. AXButton (as shown by inspect_ui)."),
        index: z.number().int().min(0).optional().describe("0-based pick among several matches."),
        app: appField,
      },
    },
    handler: async (args, { client, policy }) => {
      const { dryRun } = policy.guard({ tool: "click_element", capability: "admin", requiresInput: true });
      if (dryRun) return textResult(`[dry-run] Would press the element "${args.label as string}".`);
      const element = await pressElement(client, {
        app: args.app as string | undefined,
        role: args.role as string | undefined,
        label: args.label as string,
        index: args.index as number | undefined,
      });
      return jsonResult({ pressed: element });
    },
  },
  {
    name: "drag",
    capability: "admin",
    destructive: false,
    config: {
      title: "Drag the mouse",
      description:
        "Press at one point, move, and release at another (screen coordinates). Requires admin mode AND " +
        "MACOS_ALLOW_INPUT=true, and the `cliclick` tool (brew install cliclick).",
      inputSchema: {
        fromX: z.number().int().describe("Start X (screen points)."),
        fromY: z.number().int().describe("Start Y (screen points)."),
        toX: z.number().int().describe("End X (screen points)."),
        toY: z.number().int().describe("End Y (screen points)."),
        waitMs: z.number().int().min(0).max(5000).default(150).describe("Pause before releasing, in ms (default 150)."),
      },
    },
    handler: async (args, { client, policy }) => {
      const { dryRun } = policy.guard({ tool: "drag", capability: "admin", requiresInput: true });
      if (dryRun) return textResult("[dry-run] Would drag the mouse.");
      const from = { x: args.fromX as number, y: args.fromY as number };
      const to = { x: args.toX as number, y: args.toY as number };
      await drag(client, from, to, (args.waitMs as number | undefined) ?? 150);
      return jsonResult({ dragged: { from, to } });
    },
  },
  {
    name: "scroll",
    capability: "admin",
    destructive: false,
    config: {
      title: "Scroll",
      description:
        "Scroll the window under the mouse pointer (move_mouse first to aim). Requires admin mode AND " +
        "MACOS_ALLOW_INPUT=true, plus Accessibility permission.",
      inputSchema: {
        direction: z.enum(["up", "down", "left", "right"]).describe("Which way the content moves into view."),
        amount: z.number().int().min(1).max(5000).default(300).describe("Distance in pixels (default 300)."),
      },
    },
    handler: async (args, { client, policy }) => {
      const { dryRun } = policy.guard({ tool: "scroll", capability: "admin", requiresInput: true });
      const direction = args.direction as "up" | "down" | "left" | "right";
      const amount = (args.amount as number | undefined) ?? 300;
      if (dryRun) return textResult(`[dry-run] Would scroll ${direction} by ${amount}.`);
      // Positive wheel values scroll up / left.
      const dy = direction === "up" ? amount : direction === "down" ? -amount : 0;
      const dx = direction === "left" ? amount : direction === "right" ? -amount : 0;
      await scroll(client, dy, dx);
      return jsonResult({ scrolled: { direction, amount } });
    },
  },
];
