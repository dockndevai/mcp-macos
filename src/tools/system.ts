import { z } from "zod";
import { canonicalize, resolvePath } from "../config.js";
import {
  KEEP_AWAKE_MAX_SECONDS,
  audioDevices,
  batteryStatus,
  bluetoothStatus,
  diskUsage,
  ejectVolume,
  getDarkMode,
  keepAwake,
  listVolumes,
  networkInfo,
  powerAction,
  setAudioDevice,
  setBluetooth,
  setDarkMode,
  setWifi,
  sleepDisplay,
  sleepMac,
  volumeMountPoint,
  type PowerAction,
} from "../mac/system.js";
import type { ToolDef } from "./types.js";
import { jsonResult, textResult } from "./types.js";

const onOff = z.enum(["on", "off"]);

/**
 * System tools: battery, disks, network, Bluetooth, audio, appearance and power. Status reads need no
 * permission and are available in every mode. The reversible switches (dark mode, Wi-Fi, Bluetooth, audio
 * device, sleep, keep-awake, eject) are `write`. Restarting, shutting down and logging out are `admin`: they
 * need MACOS_ALLOW_EXEC and ask the human to confirm each call.
 */
export const systemTools: ToolDef[] = [
  {
    name: "battery_status",
    capability: "read",
    config: {
      title: "Battery status",
      description:
        "Report the power source (AC/battery), charge percent, charging state and minutes remaining. " +
        "A Mac without a battery returns { present: false }.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "battery_status", capability: "read" });
      return jsonResult(await batteryStatus(client));
    },
  },
  {
    name: "disk_usage",
    capability: "read",
    config: {
      title: "Disk usage",
      description:
        "Report size, used and available bytes and percent used per mounted volume (from `df`). By default only " +
        "real volumes (/, /System/Volumes/Data, /Volumes/*); set all=true to include system and virtual mounts.",
      inputSchema: {
        all: z.boolean().default(false).describe("Include system and virtual mounts too."),
        limit: z.number().int().min(1).max(200).default(50).describe("Maximum number of entries to return."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "disk_usage", capability: "read" });
      const rows = await diskUsage(client, (args.all as boolean | undefined) ?? false);
      return jsonResult({ volumes: rows.slice(0, (args.limit as number | undefined) ?? 50) });
    },
  },
  {
    name: "list_volumes",
    capability: "read",
    config: {
      title: "List volumes",
      description:
        "List the boot volume and every volume mounted under /Volumes, with total and free bytes. " +
        "`ejectable` marks the ones eject_volume accepts.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "list_volumes", capability: "read" });
      return jsonResult({ volumes: await listVolumes(client) });
    },
  },
  {
    name: "network_info",
    capability: "read",
    config: {
      title: "Network info",
      description:
        "List network interfaces with their addresses, the hardware ports (Wi-Fi, Ethernet, …) and the Wi-Fi " +
        "power state. The Wi-Fi network name is best effort: recent macOS hides it without Location permission, " +
        "in which case `ssid` is null (not a wrong name). MAC addresses are left out unless includeMac=true.",
      inputSchema: {
        includeInternal: z.boolean().default(false).describe("Include internal interfaces such as lo0."),
        includeMac: z.boolean().default(false).describe("Include MAC addresses."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "network_info", capability: "read" });
      return jsonResult(
        await networkInfo(client, {
          includeInternal: (args.includeInternal as boolean | undefined) ?? false,
          includeMac: (args.includeMac as boolean | undefined) ?? false,
        }),
      );
    },
  },
  {
    name: "get_appearance",
    capability: "read",
    config: {
      title: "Get appearance",
      description: "Report whether macOS is in dark or light mode. Needs no Automation permission.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "get_appearance", capability: "read" });
      return jsonResult({ appearance: (await getDarkMode(client)) ? "dark" : "light" });
    },
  },
  {
    name: "bluetooth_status",
    capability: "read",
    config: {
      title: "Bluetooth status",
      description:
        "Report whether Bluetooth is on and list paired devices (name, connected, type). Reads " +
        "`system_profiler`, which can take a few seconds. Device addresses are not returned.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(50).describe("Maximum number of devices to return."),
      },
    },
    handler: async (args, { client, policy }) => {
      policy.guard({ tool: "bluetooth_status", capability: "read" });
      const status = await bluetoothStatus(client);
      return jsonResult({ ...status, devices: status.devices?.slice(0, (args.limit as number | undefined) ?? 50) });
    },
  },
  {
    name: "audio_devices",
    capability: "read",
    config: {
      title: "Audio devices",
      description:
        "List audio devices (name, transport, input/output) and which are the default input and output. " +
        "Reads `system_profiler`, which can take a few seconds.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "audio_devices", capability: "read" });
      return jsonResult({ devices: await audioDevices(client) });
    },
  },
  {
    name: "set_dark_mode",
    capability: "write",
    config: {
      title: "Set dark mode",
      description:
        "Turn dark mode on or off, or toggle it. Uses System Events, so the host app needs Automation " +
        "permission for it.",
      inputSchema: { mode: z.enum(["on", "off", "toggle"]).describe("on, off, or toggle.") },
    },
    handler: async (args, { client, policy }) => {
      const mode = args.mode as "on" | "off" | "toggle";
      const { dryRun } = policy.guard({ tool: "set_dark_mode", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would set dark mode: ${mode}.`);
      const dark = await setDarkMode(client, mode);
      return jsonResult({ appearance: dark ? "dark" : "light" });
    },
  },
  {
    name: "set_wifi",
    capability: "write",
    config: {
      title: "Turn Wi-Fi on or off",
      description:
        "Switch the Wi-Fi radio on or off (`networksetup -setairportpower`). Turning it off drops the " +
        "current network connection, which can cut a remote session that depends on it.",
      inputSchema: { state: onOff.describe("on or off.") },
    },
    handler: async (args, { client, policy }) => {
      const state = args.state as "on" | "off";
      const { dryRun } = policy.guard({ tool: "set_wifi", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would turn Wi-Fi ${state}.`);
      const device = await setWifi(client, state === "on");
      return jsonResult({ device, wifi: state });
    },
  },
  {
    name: "set_bluetooth",
    capability: "write",
    config: {
      title: "Turn Bluetooth on or off",
      description:
        "Switch Bluetooth on or off. macOS has no built-in command for it, so this needs the optional CLI " +
        "`blueutil` (brew install blueutil).",
      inputSchema: { state: onOff.describe("on or off.") },
    },
    handler: async (args, { client, policy }) => {
      const state = args.state as "on" | "off";
      const { dryRun } = policy.guard({ tool: "set_bluetooth", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would turn Bluetooth ${state}.`);
      await setBluetooth(client, state === "on");
      return jsonResult({ bluetooth: state });
    },
  },
  {
    name: "set_audio_device",
    capability: "write",
    config: {
      title: "Set the default audio device",
      description:
        "Make an audio device the default input or output, by the exact name audio_devices reports. macOS has " +
        "no built-in command for it, so this needs the optional CLI `SwitchAudioSource` " +
        "(brew install switchaudio-osx).",
      inputSchema: {
        kind: z.enum(["input", "output"]).describe("Which default to change."),
        name: z.string().min(1).describe("Device name, as listed by audio_devices."),
      },
    },
    handler: async (args, { client, policy }) => {
      const kind = args.kind as "input" | "output";
      const name = args.name as string;
      const { dryRun } = policy.guard({ tool: "set_audio_device", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would set the default ${kind} device to '${name}'.`);
      await setAudioDevice(client, kind, name);
      return jsonResult({ kind, device: name });
    },
  },
  {
    name: "sleep_display",
    capability: "write",
    config: {
      title: "Sleep the display",
      description:
        "Turn the display off now (`pmset displaysleepnow`). The Mac locks only when \"Require password after " +
        "screen saver begins or display is turned off\" is enabled in System Settings; otherwise a key press wakes it.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      const { dryRun } = policy.guard({ tool: "sleep_display", capability: "write" });
      if (dryRun) return textResult("[dry-run] Would put the display to sleep.");
      await sleepDisplay(client);
      return jsonResult({ ok: true });
    },
  },
  {
    name: "sleep_mac",
    capability: "write",
    config: {
      title: "Sleep the Mac",
      description:
        "Put the whole Mac to sleep now (`pmset sleepnow`). Running work is paused and remote sessions to this " +
        "Mac drop until someone wakes it.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      const { dryRun } = policy.guard({ tool: "sleep_mac", capability: "write" });
      if (dryRun) return textResult("[dry-run] Would put the Mac to sleep.");
      await sleepMac(client);
      return jsonResult({ ok: true });
    },
  },
  {
    name: "keep_awake",
    capability: "write",
    config: {
      title: "Keep the Mac awake",
      description:
        `Stop the display and the Mac from sleeping for a fixed time (at most ${KEEP_AWAKE_MAX_SECONDS} seconds) ` +
        "by starting `caffeinate`. It stops on its own when the time is up; the returned pid lets kill_process " +
        "end it sooner.",
      inputSchema: {
        seconds: z
          .number()
          .int()
          .min(1)
          .max(KEEP_AWAKE_MAX_SECONDS)
          .describe(`How long to stay awake, in seconds (1 to ${KEEP_AWAKE_MAX_SECONDS}).`),
      },
    },
    handler: async (args, { policy }) => {
      const seconds = args.seconds as number;
      const { dryRun } = policy.guard({ tool: "keep_awake", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would keep the Mac awake for ${seconds} seconds.`);
      return jsonResult(await keepAwake(seconds));
    },
  },
  {
    name: "eject_volume",
    capability: "write",
    config: {
      title: "Eject a volume",
      description:
        "Unmount and eject an external volume by its mount point (/Volumes/<name>, see list_volumes). Refuses " +
        "the boot volume and anything outside /Volumes, honours the path allowlist, and fails safely if files " +
        "on the volume are in use.",
      inputSchema: { path: z.string().min(1).describe("Mount point of the volume, e.g. /Volumes/Backup.") },
    },
    handler: async (args, { client, policy }) => {
      const abs = await canonicalize(resolvePath(args.path as string));
      const { dryRun } = policy.guard({ tool: "eject_volume", capability: "write", path: abs, pathMutation: true });
      const mount = volumeMountPoint(abs);
      if (dryRun) return textResult(`[dry-run] Would eject ${mount}.`);
      await ejectVolume(client, mount);
      return jsonResult({ ejected: true, path: mount });
    },
  },
  {
    name: "power_action",
    capability: "admin",
    destructive: true,
    config: {
      title: "Restart, shut down or log out",
      description:
        "Restart or shut down the Mac, or log the current user out, through System Events. Apps may ask to " +
        "save work first, and unsaved work can be lost. Requires admin mode AND MACOS_ALLOW_EXEC=true, and the " +
        "human confirms each call.",
      inputSchema: {
        action: z.enum(["restart", "shut_down", "log_out"]).describe("restart, shut_down or log_out."),
      },
    },
    handler: async (args, { client, policy, confirm }) => {
      const action = args.action as PowerAction;
      const { dryRun } = policy.guard({
        tool: "power_action",
        capability: "admin",
        requiresExec: true,
        destructive: true,
      });
      const what = action === "log_out" ? "log out the current user" : `${action.replace("_", " ")} the Mac`;
      if (dryRun) return textResult(`[dry-run] Would ${what}.`);
      const ok = await confirm.confirm({ action: what, target: action });
      if (!ok.approved) return textResult(`Power action cancelled — ${ok.reason}.`);
      await powerAction(client, action);
      return jsonResult({ requested: action });
    },
  },
];
