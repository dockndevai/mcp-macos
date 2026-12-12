import { z } from "zod";
import {
  clickMenuItem,
  focusWindow,
  listInstalledApps,
  listMenuItems,
  listWindows,
  mainScreenBounds,
  moveResizeWindow,
  setWindowState,
  tileRect,
  type WindowResult,
  type WindowTarget,
} from "../mac/windows.js";
import type { ToolDef } from "./types.js";
import { jsonResult, textResult } from "./types.js";

/**
 * Window, menu and installed-app tools. Listing windows and menus needs Accessibility (System Events);
 * listing installed apps only reads the application folders. Focusing, moving, resizing and minimizing a
 * window are reversible, scoped changes (`write`). Clicking a menu item can trigger any command of the
 * app, so it sits with the other GUI input tools: admin mode AND MACOS_ALLOW_INPUT.
 */

const appField = z.string().min(1).optional();
const windowFields = {
  app: appField.describe("App name as shown by list_apps (e.g. Safari). Default: the frontmost app."),
  title: z.string().optional().describe("Exact window title (see list_windows). Wins over index; if several windows share it, pass index too."),
  index: z.number().int().min(1).max(500).optional().describe("1-based window index within the app (see list_windows). Default: the front window."),
};

const COORD = { min: -20_000, max: 20_000 };
const EXTENT = { min: 1, max: 20_000 };

const targetOf = (args: Record<string, unknown>): WindowTarget => ({
  app: args.app as string | undefined,
  title: args.title as string | undefined,
  index: args.index as number | undefined,
});

const describeTarget = (t: WindowTarget): string =>
  `${t.title ? `window ${JSON.stringify(t.title)}` : t.index ? `window ${t.index}` : "the front window"} of ${t.app ?? "the frontmost app"}`;

const resultOf = (r: WindowResult) => ({ app: r.app, title: r.title, index: r.index, position: { x: r.position[0], y: r.position[1] }, size: { width: r.size[0], height: r.size[1] } });

export const windowTools: ToolDef[] = [
  {
    name: "list_windows",
    capability: "read",
    config: {
      title: "List windows",
      description:
        "List the windows of running apps (all non-background apps, or one): app, title, 1-based index, position, size, " +
        "minimized and full-screen state. Needs the Accessibility permission. Titles and indexes feed the window tools.",
      inputSchema: {
        app: appField.describe("Only this app (name as shown by list_apps). Default: every non-background app."),
        limit: z.number().int().min(1).max(500).default(100).describe("Maximum windows to return."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "list_windows", capability: "read" });
      return jsonResult(await listWindows(client, { app: args.app as string | undefined, limit: (args.limit as number | undefined) ?? 100 }));
    },
  },
  {
    name: "list_installed_apps",
    capability: "read",
    config: {
      title: "List installed apps",
      description:
        "List the .app bundles installed in /Applications, /System/Applications and ~/Applications (name and path), whether or not " +
        "they are running. For apps that are running now, use list_apps. Reads folders only; no permission needed.",
      inputSchema: {
        filter: z.string().min(1).optional().describe("Case-insensitive substring of the app name."),
        limit: z.number().int().min(1).max(1000).default(200).describe("Maximum apps to return."),
      },
    },
    handler: async (args, { policy }) => {
      policy.guard({ tool: "list_installed_apps", capability: "read" });
      return jsonResult(
        await listInstalledApps({
          filter: args.filter as string | undefined,
          limit: (args.limit as number | undefined) ?? 200,
          allow: (path) => policy.isPathAllowed(path),
        }),
      );
    },
  },
  {
    name: "list_menu_items",
    capability: "read",
    config: {
      title: "List menu items",
      description:
        "Show the menu bar of an app: its menu titles, and the items of one menu when `menu` is given (title, enabled, has a submenu). " +
        "Needs the Accessibility permission. Use the titles with click_menu_item.",
      inputSchema: {
        app: appField.describe("App name as shown by list_apps. Default: the frontmost app."),
        menu: z.string().min(1).optional().describe('Menu title (e.g. "File") to list its items. Omit to list the menu titles.'),
        limit: z.number().int().min(1).max(300).default(100).describe("Maximum menus or items to return."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "list_menu_items", capability: "read" });
      return jsonResult(
        await listMenuItems(client, {
          app: args.app as string | undefined,
          menu: args.menu as string | undefined,
          limit: (args.limit as number | undefined) ?? 100,
        }),
      );
    },
  },
  {
    name: "focus_window",
    capability: "write",
    config: {
      title: "Focus a window",
      description:
        "Bring a window to the front and make its app frontmost. Pick it by app plus exact title or index (see list_windows). " +
        "Needs the Accessibility permission.",
      inputSchema: windowFields,
    },
    handler: async (args, { client, policy }) => {
      const target = targetOf(args);
      const { dryRun } = policy.guard({ tool: "focus_window", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would focus ${describeTarget(target)}.`);
      return jsonResult(resultOf(await focusWindow(client, target)));
    },
  },
  {
    name: "move_resize_window",
    capability: "write",
    config: {
      title: "Move or resize a window",
      description:
        "Set the position (x and y together) and/or size (width and height together) of a window, in screen points from the top-left " +
        "of the main display. Default target: the front window of the frontmost app. Needs the Accessibility permission.",
      inputSchema: {
        ...windowFields,
        x: z.number().int().min(COORD.min).max(COORD.max).optional().describe("New left edge. Needs y."),
        y: z.number().int().min(COORD.min).max(COORD.max).optional().describe("New top edge. Needs x."),
        width: z.number().int().min(EXTENT.min).max(EXTENT.max).optional().describe("New width. Needs height."),
        height: z.number().int().min(EXTENT.min).max(EXTENT.max).optional().describe("New height. Needs width."),
      },
    },
    handler: async (args, { client, policy }) => {
      const { x, y, width, height } = args as Record<string, number | undefined>;
      const target = targetOf(args);
      const { dryRun } = policy.guard({ tool: "move_resize_window", capability: "write" });
      if ((x === undefined) !== (y === undefined)) return textResult("Pass x and y together.");
      if ((width === undefined) !== (height === undefined)) return textResult("Pass width and height together.");
      if (x === undefined && width === undefined) return textResult("Nothing to do: pass x and y, width and height, or both.");
      if (dryRun) return textResult(`[dry-run] Would move/resize ${describeTarget(target)}.`);
      const result = await moveResizeWindow(client, target, {
        position: x !== undefined && y !== undefined ? { x, y } : undefined,
        size: width !== undefined && height !== undefined ? { width, height } : undefined,
      });
      return jsonResult(resultOf(result));
    },
  },
  {
    name: "set_window_state",
    capability: "write",
    config: {
      title: "Minimize, restore or full-screen a window",
      description:
        "Minimize or restore a window, or enter or leave full screen, through its accessibility attributes. Default target: the front " +
        "window of the frontmost app. Needs the Accessibility permission.",
      inputSchema: {
        ...windowFields,
        action: z.enum(["minimize", "restore", "fullscreen", "exit_fullscreen"]).describe("What to do with the window."),
      },
    },
    handler: async (args, { client, policy }) => {
      const target = targetOf(args);
      const action = args.action as "minimize" | "restore" | "fullscreen" | "exit_fullscreen";
      const { dryRun } = policy.guard({ tool: "set_window_state", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would ${action.replace("_", " ")} ${describeTarget(target)}.`);
      return jsonResult({ action, ...resultOf(await setWindowState(client, target, action)) });
    },
  },
  {
    name: "tile_window",
    capability: "write",
    config: {
      title: "Tile a window",
      description:
        "Snap a window to a part of the main screen's visible area (menu bar and Dock excluded): left or right half, top or bottom half, " +
        "maximize, or a centered 60% window. Default target: the front window of the frontmost app. Needs the Accessibility permission.",
      inputSchema: {
        ...windowFields,
        position: z.enum(["left", "right", "top", "bottom", "maximize", "center"]).describe("Where to put the window."),
      },
    },
    handler: async (args, { client, policy }) => {
      const target = targetOf(args);
      const position = args.position as "left" | "right" | "top" | "bottom" | "maximize" | "center";
      const { dryRun } = policy.guard({ tool: "tile_window", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would tile ${describeTarget(target)} to ${position}.`);
      const r = tileRect(await mainScreenBounds(client), position);
      const result = await moveResizeWindow(client, target, {
        position: { x: r.x, y: r.y },
        size: { width: r.width, height: r.height },
      });
      return jsonResult({ tiled: position, ...resultOf(result) });
    },
  },
  {
    name: "click_menu_item",
    capability: "admin",
    destructive: false,
    config: {
      title: "Click a menu item",
      description:
        "Click an item of an app's menu bar by path (menu, item, optional submenu item), e.g. File > Export As > PDF. This runs any command " +
        "the app offers. Requires admin mode AND MACOS_ALLOW_INPUT=true, and the Accessibility permission. Use list_menu_items for the titles.",
      inputSchema: {
        app: appField.describe("App name as shown by list_apps. Default: the frontmost app."),
        menu: z.string().min(1).describe('Menu bar title, e.g. "File".'),
        item: z.string().min(1).describe("Title of the item in that menu (an item with a submenu needs `submenu`)."),
        submenu: z.string().min(1).optional().describe("Title of an item inside the submenu of `item`."),
      },
    },
    handler: async (args, { client, policy }) => {
      const path = [args.menu as string, args.item as string, ...(args.submenu ? [args.submenu as string] : [])].join(" > ");
      const { dryRun } = policy.guard({ tool: "click_menu_item", capability: "admin", requiresInput: true });
      if (dryRun) return textResult(`[dry-run] Would click menu item ${path}.`);
      const r = await clickMenuItem(client, {
        app: args.app as string | undefined,
        menu: args.menu as string,
        item: args.item as string,
        submenu: args.submenu as string | undefined,
      });
      return jsonResult({ clicked: path, app: r.app });
    },
  },
];
