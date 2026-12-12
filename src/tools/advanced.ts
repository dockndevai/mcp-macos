import { z } from "zod";
import {
  checkPermissions,
  currentDefaultsValue,
  deleteDefaultsKey,
  formatDefaultsValue,
  launchDirectories,
  listDefaultsDomains,
  listLaunchPlists,
  listLaunchdServices,
  listLoginItems,
  manageLaunchAgent,
  queryLogs,
  readDefaults,
  writeDefaults,
  assertDefaultsDomain,
  assertDefaultsKey,
  assertLaunchdLabel,
  type DefaultsType,
  type LaunchAgentAction,
} from "../mac/advanced.js";
import type { ToolDef } from "./types.js";
import { jsonResult, textResult } from "./types.js";

const domainSchema = z
  .string()
  .min(1)
  .describe("Preference domain, e.g. com.apple.dock, or -g / NSGlobalDomain for the global domain. Not a path.");
const keySchema = z.string().min(1).describe("Preference key, e.g. autohide.");

/** Preference values can be long (a dictionary); the confirmation shows a short form. */
const shorten = (s: string | undefined, max = 200) => (s === undefined ? "not set" : s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * System introspection and configuration tools. Reads (permission probes, preferences, launchd, login
 * items, logs) are available in every mode and change nothing. Writing or deleting a preference and
 * starting, stopping, enabling or disabling a launch agent change persistent system configuration, so they
 * are admin tools: they need MACOS_ALLOW_EXEC=true and ask the human to confirm each call.
 */
export const advancedTools: ToolDef[] = [
  {
    name: "check_permissions",
    capability: "read",
    config: {
      title: "Check macOS permissions",
      description:
        "Report which macOS privacy permissions the host process has (Accessibility, Screen Recording, Full Disk " +
        "Access; Automation cannot be checked without a prompt) as granted, denied or unknown, with the tools each " +
        "one affects and the System Settings pane that grants it, plus whether the optional `cliclick` helper is " +
        "installed. Shows no prompt. Call it before a task that needs one.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "check_permissions", capability: "read" });
      return jsonResult(await checkPermissions(client));
    },
  },
  {
    name: "read_defaults",
    capability: "read",
    config: {
      title: "Read preferences",
      description:
        "Read a preference domain, or one key of it, with `defaults read` (a key also reports its type). Values " +
        "are returned verbatim, so a domain can contain personal data. Output is capped.",
      inputSchema: {
        domain: domainSchema,
        key: keySchema.optional().describe("Read only this key. Omit to read the whole domain."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "read_defaults", capability: "read" });
      return jsonResult(await readDefaults(client, args.domain as string, args.key as string | undefined));
    },
  },
  {
    name: "list_defaults_domains",
    capability: "read",
    config: {
      title: "List preference domains",
      description: "List the preference domains that have settings for the current user (`defaults domains`).",
      inputSchema: {
        filter: z.string().optional().describe("Only domains containing this text (case-insensitive)."),
        limit: z.number().int().min(1).max(1000).default(200).describe("Max domains (default 200)."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "list_defaults_domains", capability: "read" });
      const limit = (args.limit as number | undefined) ?? 200;
      const filter = (args.filter as string | undefined)?.toLowerCase();
      const all = await listDefaultsDomains(client);
      const domains = filter ? all.filter((d) => d.toLowerCase().includes(filter)) : all;
      return jsonResult({ total: domains.length, domains: domains.slice(0, limit), truncated: domains.length > limit });
    },
  },
  {
    name: "list_launchd_services",
    capability: "read",
    config: {
      title: "List launchd services",
      description:
        "List the launchd jobs loaded for the current user (`launchctl list`): label, pid when running, and the " +
        "last exit status. Apple's own services are hidden by default.",
      inputSchema: {
        filter: z.string().optional().describe("Only labels containing this text (case-insensitive)."),
        hideApple: z.boolean().default(true).describe("Hide com.apple.* services (default true)."),
        limit: z.number().int().min(1).max(500).default(100).describe("Max rows (default 100)."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "list_launchd_services", capability: "read" });
      return jsonResult(
        await listLaunchdServices(client, {
          filter: args.filter as string | undefined,
          hideApple: (args.hideApple as boolean | undefined) ?? true,
          limit: (args.limit as number | undefined) ?? 100,
        }),
      );
    },
  },
  {
    name: "list_launch_agents",
    capability: "read",
    config: {
      title: "List launch agent files",
      description:
        "List the launchd property-list files that start things on their own: ~/Library/LaunchAgents, " +
        "/Library/LaunchAgents and /Library/LaunchDaemons. Reports file names only (the label is the name without " +
        ".plist); the files are not opened. Honours the path allowlist.",
      inputSchema: {},
    },
    handler: async (_args, { policy }) => {
      policy.guard({ tool: "list_launch_agents", capability: "read" });
      const dirs = launchDirectories().filter((d) => policy.isPathAllowed(d.directory));
      return jsonResult(await listLaunchPlists(dirs));
    },
  },
  {
    name: "list_login_items",
    capability: "read",
    config: {
      title: "List login items",
      description:
        "List the apps that open at login (name, path, hidden) as System Events reports them. Needs Automation " +
        "permission for System Events. Items added by an app's own helper (Background Items) may not appear.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "list_login_items", capability: "read" });
      return jsonResult(await listLoginItems(client));
    },
  },
  {
    name: "query_logs",
    capability: "read",
    config: {
      title: "Query the system log",
      description:
        "Search the unified log (`log show`) for the last few minutes, filtered by process name and/or message " +
        "text; at least one filter is required. Returns the newest lines. Logs can contain personal data.",
      inputSchema: {
        minutes: z.number().int().min(1).max(60).default(5).describe("How far back to look, in minutes (default 5)."),
        process: z.string().optional().describe("Only this process, e.g. Finder. Letters, digits, space and . _ -"),
        contains: z
          .string()
          .optional()
          .describe("Only messages containing this text (case-insensitive). Letters, digits, space and . _ -"),
        limit: z.number().int().min(1).max(2000).default(200).describe("Max lines, newest last (default 200)."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "query_logs", capability: "read" });
      return jsonResult(
        await queryLogs(client, {
          minutes: (args.minutes as number | undefined) ?? 5,
          process: args.process as string | undefined,
          contains: args.contains as string | undefined,
          limit: (args.limit as number | undefined) ?? 200,
        }),
      );
    },
  },
  {
    name: "write_defaults",
    capability: "admin",
    destructive: true,
    config: {
      title: "Write a preference",
      description:
        "Set one preference key with `defaults write`, with an explicit type. Requires admin mode AND " +
        "MACOS_ALLOW_EXEC=true; the human sees the current and new value and confirms. Some apps only pick " +
        "the change up after a restart.",
      inputSchema: {
        domain: domainSchema,
        key: keySchema,
        type: z.enum(["string", "bool", "int", "float"]).describe("Value type."),
        value: z
          .union([z.string(), z.number(), z.boolean()])
          .describe("New value: true/false for bool, a whole number for int, a number for float."),
      },
    },
    handler: async (args, { client, policy, confirm }) => {
      const domain = args.domain as string;
      const key = args.key as string;
      const type = args.type as DefaultsType;
      const { dryRun } = policy.guard({
        tool: "write_defaults",
        capability: "admin",
        requiresExec: true,
        destructive: true,
      });
      assertDefaultsDomain(domain);
      assertDefaultsKey(key);
      const value = formatDefaultsValue(type, args.value as string | number | boolean);
      if (dryRun) return textResult(`[dry-run] Would set ${domain} ${key} to ${type} ${shorten(value)}.`);
      const current = await currentDefaultsValue(client, domain, key);
      const ok = await confirm.confirm({
        action: "write preference",
        target: `${domain} ${key}`,
        details: { type, newValue: shorten(value), currentValue: shorten(current) },
        reversible: true,
        probe: () => currentDefaultsValue(client, domain, key),
      });
      if (!ok.approved) return textResult(`Write cancelled — ${ok.reason}.`);
      await writeDefaults(client, domain, key, type, value);
      return jsonResult({ written: true, domain, key, type, value, previous: current ?? null });
    },
  },
  {
    name: "delete_defaults_key",
    capability: "admin",
    destructive: true,
    config: {
      title: "Delete a preference key",
      description:
        "Remove one key from a preference domain with `defaults delete` (the app falls back to its default). A " +
        "key is required: a whole domain is never deleted. Requires admin mode AND MACOS_ALLOW_EXEC=true; the " +
        "human sees the current value and confirms.",
      inputSchema: { domain: domainSchema, key: keySchema },
    },
    handler: async (args, { client, policy, confirm }) => {
      const domain = args.domain as string;
      const key = args.key as string;
      const { dryRun } = policy.guard({
        tool: "delete_defaults_key",
        capability: "admin",
        requiresExec: true,
        destructive: true,
      });
      assertDefaultsDomain(domain);
      assertDefaultsKey(key);
      if (dryRun) return textResult(`[dry-run] Would delete ${domain} ${key}.`);
      const current = await currentDefaultsValue(client, domain, key);
      const ok = await confirm.confirm({
        action: "delete preference key",
        target: `${domain} ${key}`,
        details: { currentValue: shorten(current) },
        probe: () => currentDefaultsValue(client, domain, key),
      });
      if (!ok.approved) return textResult(`Delete cancelled — ${ok.reason}.`);
      await deleteDefaultsKey(client, domain, key);
      return jsonResult({ deleted: true, domain, key, previous: current ?? null });
    },
  },
  {
    name: "manage_launch_agent",
    capability: "admin",
    destructive: true,
    config: {
      title: "Manage a launch agent",
      description:
        "Start, stop (SIGTERM), enable or disable a launchd service of the current user by label, in the " +
        "gui/<uid> domain only (no system services, no sudo). enable/disable persist across logins. Requires " +
        "admin mode AND MACOS_ALLOW_EXEC=true; the human confirms each call.",
      inputSchema: {
        label: z.string().min(1).describe("The service label (see list_launchd_services / list_launch_agents)."),
        action: z
          .enum(["start", "stop", "enable", "disable"])
          .describe("start = launchctl kickstart; stop = send SIGTERM; enable/disable = persistent override."),
      },
    },
    handler: async (args, { client, policy, confirm }) => {
      const label = args.label as string;
      const action = args.action as LaunchAgentAction;
      const { dryRun } = policy.guard({
        tool: "manage_launch_agent",
        capability: "admin",
        requiresExec: true,
        destructive: true,
      });
      assertLaunchdLabel(label);
      if (dryRun) return textResult(`[dry-run] Would ${action} the launch agent ${label}.`);
      const ok = await confirm.confirm({
        action: `${action} launch agent`,
        target: label,
        reversible: true,
      });
      if (!ok.approved) return textResult(`Launch agent change cancelled — ${ok.reason}.`);
      await manageLaunchAgent(client, action, label);
      return jsonResult({ done: true, action, label });
    },
  },
];
