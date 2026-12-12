import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { MacError, type MacClient } from "./client.js";

/**
 * System controls and status: battery, disks, network, Bluetooth, audio, appearance, power.
 * Exported functions take the `MacClient` first; the `parse*` functions are pure (text in, typed object out).
 */

// `system_profiler` can take a few seconds and prints a lot of JSON; give it room so the document is not cut.
const PROFILER_TIMEOUT_MS = 30_000;
const PROFILER_MAX_BYTES = 4 * 1024 * 1024;
const WIFI_PORT = /^(wi-?fi|airport)$/i;

/** Longest `keep_awake` request (4 hours). The caffeinate process exits on its own at the end of it. */
export const KEEP_AWAKE_MAX_SECONDS = 4 * 60 * 60;

/** Run a command that must succeed; its stdout is returned, a failure becomes a `MacError`. */
async function runOk(client: MacClient, command: string, args: string[], timeoutMs?: number): Promise<string> {
  const r = await client.run(command, args, { timeoutMs });
  if (r.timedOut) throw new MacError(`${command} timed out.`);
  if (r.code !== 0) throw new MacError(`${command} failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
  return r.stdout;
}

// ---- battery ----

export interface BatteryStatus {
  present: boolean;
  source?: "ac" | "battery" | "ups" | "unknown";
  percent?: number;
  state?: "charging" | "discharging" | "charged" | "finishing_charge" | "not_charging" | "unknown";
  /** Minutes until empty (discharging) or full (charging); null while macOS has no estimate yet. */
  minutesRemaining?: number | null;
}

/** Parse `pmset -g batt`. A Mac with no battery (a desktop) yields `{ present: false }`. */
export function parseBattery(text: string): BatteryStatus {
  const drawing = /Now drawing from '([^']*)'/.exec(text)?.[1].toLowerCase() ?? "";
  const source = drawing.startsWith("ac")
    ? "ac"
    : drawing.startsWith("battery")
      ? "battery"
      : drawing.startsWith("ups")
        ? "ups"
        : "unknown";
  for (const line of text.split("\n")) {
    const m = /(\d+)%;?\s*(.*)$/.exec(line);
    if (!m || /present:\s*false/.test(line)) continue;
    const detail = m[2].toLowerCase();
    const state = detail.includes("not charging")
      ? "not_charging"
      : detail.includes("discharging")
        ? "discharging"
        : detail.includes("finishing charge")
          ? "finishing_charge"
          : detail.includes("charging")
            ? "charging"
            : detail.includes("charged")
              ? "charged"
              : "unknown";
    const time = /(\d+):(\d{2})\s+remaining/.exec(line);
    return {
      present: true,
      source,
      percent: Number(m[1]),
      state,
      minutesRemaining: time ? Number(time[1]) * 60 + Number(time[2]) : null,
    };
  }
  return { present: false };
}

export async function batteryStatus(client: MacClient): Promise<BatteryStatus> {
  return parseBattery(await runOk(client, "pmset", ["-g", "batt"]));
}

// ---- disks ----

export interface DiskUsage {
  filesystem: string;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  percentUsed: number;
  mountPoint: string;
}

/** Parse `df -kP` (1 KiB blocks, POSIX layout). Filesystem and mount point may contain spaces. */
export function parseDf(text: string): DiskUsage[] {
  const rows: DiskUsage[] = [];
  for (const line of text.split("\n").slice(1)) {
    const m = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(\/.*)$/.exec(line.trimEnd());
    if (!m) continue;
    rows.push({
      filesystem: m[1],
      sizeBytes: Number(m[2]) * 1024,
      usedBytes: Number(m[3]) * 1024,
      availableBytes: Number(m[4]) * 1024,
      percentUsed: Number(m[5]),
      mountPoint: m[6],
    });
  }
  return rows;
}

/** Real, user-relevant volumes: the boot volume, its Data volume, and anything mounted under /Volumes. */
export function isRealVolume(mountPoint: string): boolean {
  return mountPoint === "/" || mountPoint === "/System/Volumes/Data" || mountPoint.startsWith("/Volumes/");
}

async function readDf(client: MacClient): Promise<DiskUsage[]> {
  return parseDf(await runOk(client, "df", ["-kP"]));
}

export async function diskUsage(client: MacClient, all: boolean): Promise<DiskUsage[]> {
  const rows = await readDf(client);
  return all ? rows : rows.filter((r) => isRealVolume(r.mountPoint));
}

export interface VolumeInfo {
  name: string;
  mountPoint: string;
  boot: boolean;
  sizeBytes: number;
  availableBytes: number;
  /** True for volumes `eject_volume` can take (everything but the boot volume). */
  ejectable: boolean;
}

/** The boot volume plus every volume mounted directly under /Volumes. */
export async function listVolumes(client: MacClient): Promise<VolumeInfo[]> {
  const rows = await readDf(client);
  return rows
    .filter((r) => r.mountPoint === "/" || path.dirname(r.mountPoint) === "/Volumes")
    .map((r) => {
      const boot = r.mountPoint === "/";
      return {
        name: boot ? "Boot volume" : path.basename(r.mountPoint),
        mountPoint: r.mountPoint,
        boot,
        sizeBytes: r.sizeBytes,
        availableBytes: r.availableBytes,
        ejectable: !boot,
      };
    });
}

/**
 * Check that a canonical path is the mount point of one volume directly under /Volumes. The boot volume is
 * listed there as a symlink, so after canonicalization it resolves to `/` and is refused here.
 */
export function volumeMountPoint(abs: string): string {
  if (path.dirname(abs) !== "/Volumes") {
    throw new MacError(
      `'${abs}' is not the mount point of an external volume. Pass a path like /Volumes/<name> (see list_volumes); the boot volume cannot be ejected.`,
    );
  }
  return abs;
}

export async function ejectVolume(client: MacClient, abs: string): Promise<void> {
  const mount = volumeMountPoint(abs);
  const volumes = await listVolumes(client);
  if (!volumes.some((v) => v.ejectable && v.mountPoint === mount)) {
    throw new MacError(`'${mount}' is not a mounted volume (see list_volumes).`);
  }
  await runOk(client, "diskutil", ["eject", mount], 60_000);
}

// ---- network ----

export interface HardwarePort {
  port: string;
  device: string;
  mac: string | null;
}

/** Parse `networksetup -listallhardwareports` into one entry per port. */
export function parseHardwarePorts(text: string): HardwarePort[] {
  const ports: HardwarePort[] = [];
  let current: { port: string; device?: string; mac?: string | null } | undefined;
  const flush = () => {
    if (current?.device) ports.push({ port: current.port, device: current.device, mac: current.mac ?? null });
    current = undefined;
  };
  for (const line of text.split("\n")) {
    const kv = /^([^:]+):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    if (kv[1] === "Hardware Port") {
      flush();
      current = { port: kv[2].trim() };
    } else if (current && kv[1] === "Device") {
      current.device = kv[2].trim();
    } else if (current && kv[1] === "Ethernet Address") {
      const mac = kv[2].trim();
      current.mac = /^[0-9a-f]{1,2}(:[0-9a-f]{1,2}){5}$/i.test(mac) ? mac : null;
    }
  }
  flush();
  return ports;
}

/** `networksetup -getairportpower <dev>` prints `Wi-Fi Power (en0): On`. */
export function parseWifiPower(text: string): boolean | null {
  const m = /:\s*(on|off)\s*$/im.exec(text);
  return m ? m[1].toLowerCase() === "on" : null;
}

/**
 * `networksetup -getairportnetwork <dev>` prints `Current Wi-Fi Network: <name>`. Recent macOS hides the name
 * from processes without Location permission (it then says the Mac is not associated, or prints `<redacted>`),
 * so anything but a plain name is `null` rather than a wrong answer.
 */
export function parseSsid(text: string): string | null {
  const m = /^Current (?:Wi-Fi|AirPort) Network:\s*(.+)$/m.exec(text.trim());
  const ssid = m?.[1].trim();
  return ssid && !/^<?redacted>?$/i.test(ssid) ? ssid : null;
}

/** The Wi-Fi device (e.g. `en0`) among the hardware ports, if the Mac has one. */
export function findWifiDevice(ports: HardwarePort[]): string | undefined {
  return ports.find((p) => WIFI_PORT.test(p.port))?.device;
}

export interface NetworkAddress {
  address: string;
  family: "IPv4" | "IPv6";
  netmask: string;
}

export interface NetworkInterfaceInfo {
  name: string;
  addresses: NetworkAddress[];
  mac?: string;
}

export interface NetworkInfo {
  interfaces: NetworkInterfaceInfo[];
  hardwarePorts: Array<{ port: string; device: string; mac?: string | null }>;
  wifi: { device: string; power: boolean | null; ssid: string | null } | null;
}

export interface NetworkInfoOptions {
  includeInternal: boolean;
  includeMac: boolean;
  /** Injected by tests; defaults to `os.networkInterfaces()`. */
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

async function hardwarePorts(client: MacClient): Promise<HardwarePort[]> {
  const r = await client.run("networksetup", ["-listallhardwareports"]);
  return r.code === 0 ? parseHardwarePorts(r.stdout) : [];
}

export async function networkInfo(client: MacClient, opts: NetworkInfoOptions): Promise<NetworkInfo> {
  const interfaces: NetworkInterfaceInfo[] = [];
  for (const [name, list] of Object.entries(opts.interfaces ?? os.networkInterfaces())) {
    const entries = (list ?? []).filter((i) => opts.includeInternal || !i.internal);
    if (entries.length === 0) continue;
    const info: NetworkInterfaceInfo = {
      name,
      addresses: entries.map((i) => ({ address: i.address, family: i.family, netmask: i.netmask })),
    };
    if (opts.includeMac) info.mac = entries[0].mac;
    interfaces.push(info);
  }

  const ports = await hardwarePorts(client);
  const device = findWifiDevice(ports);
  let wifi: NetworkInfo["wifi"] = null;
  if (device) {
    const power = await client.run("networksetup", ["-getairportpower", device]);
    const powered = power.code === 0 ? parseWifiPower(power.stdout) : null;
    let ssid: string | null = null;
    if (powered) {
      const net = await client.run("networksetup", ["-getairportnetwork", device]);
      ssid = net.code === 0 ? parseSsid(net.stdout) : null;
    }
    wifi = { device, power: powered, ssid };
  }
  return {
    interfaces,
    hardwarePorts: ports.map((p) => (opts.includeMac ? p : { port: p.port, device: p.device })),
    wifi,
  };
}

export async function setWifi(client: MacClient, on: boolean): Promise<string> {
  const device = findWifiDevice(await hardwarePorts(client));
  if (!device) throw new MacError("No Wi-Fi hardware port found on this Mac.");
  // networksetup reports some failures on stdout while still exiting 0.
  const out = await runOk(client, "networksetup", ["-setairportpower", device, on ? "on" : "off"]);
  if (/error/i.test(out)) throw new MacError(`networksetup failed: ${out.trim()}`);
  return device;
}

// ---- Bluetooth ----

export interface BluetoothDevice {
  name: string;
  connected: boolean;
  type: string | null;
}

export interface BluetoothStatus {
  available: boolean;
  power?: "on" | "off" | "unknown";
  devices?: BluetoothDevice[];
}

/** Parse `system_profiler SPBluetoothDataType -json`. Device addresses are deliberately left out. */
export function parseBluetooth(json: string): BluetoothStatus {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new MacError("system_profiler returned unreadable Bluetooth data.");
  }
  const section = (data as { SPBluetoothDataType?: Array<Record<string, unknown>> }).SPBluetoothDataType?.[0];
  const props = section?.controller_properties as Record<string, unknown> | undefined;
  if (!section || !props) return { available: false };
  const state = String(props.controller_state ?? "");
  const devices: BluetoothDevice[] = [];
  for (const [key, connected] of [["device_connected", true], ["device_not_connected", false]] as const) {
    const groups = section[key];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const [name, detail] of Object.entries(group as Record<string, Record<string, unknown>>)) {
        const type = detail?.device_minorType;
        devices.push({ name, connected, type: typeof type === "string" ? type : null });
      }
    }
  }
  return {
    available: true,
    power: state === "attrib_on" ? "on" : state === "attrib_off" ? "off" : "unknown",
    devices,
  };
}

export async function bluetoothStatus(client: MacClient): Promise<BluetoothStatus> {
  const out = await client.run("system_profiler", ["SPBluetoothDataType", "-json"], {
    timeoutMs: PROFILER_TIMEOUT_MS,
    maxBytes: PROFILER_MAX_BYTES,
  });
  if (out.timedOut) throw new MacError("system_profiler timed out reading Bluetooth data.");
  if (out.code !== 0) throw new MacError(`system_profiler failed: ${out.stderr.trim() || `exit ${out.code}`}`);
  return parseBluetooth(out.stdout);
}

export async function setBluetooth(client: MacClient, on: boolean): Promise<void> {
  await client.requireCommand("blueutil", "Bluetooth control", "brew install blueutil");
  await runOk(client, "blueutil", ["--power", on ? "1" : "0"]);
}

// ---- audio ----

export interface AudioDevice {
  name: string;
  transport: string | null;
  input: boolean;
  output: boolean;
  defaultInput: boolean;
  defaultOutput: boolean;
  defaultSystemOutput: boolean;
}

/** Parse `system_profiler SPAudioDataType -json`. */
export function parseAudio(json: string): AudioDevice[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new MacError("system_profiler returned unreadable audio data.");
  }
  const sections = (data as { SPAudioDataType?: Array<{ _items?: Array<Record<string, unknown>> }> }).SPAudioDataType;
  const yes = (v: unknown) => v === "spaudio_yes";
  const devices: AudioDevice[] = [];
  for (const item of sections?.flatMap((s) => s._items ?? []) ?? []) {
    if (typeof item._name !== "string") continue;
    const transport = item.coreaudio_device_transport;
    devices.push({
      name: item._name,
      transport: typeof transport === "string" ? transport.replace(/^coreaudio_device_type_/, "") : null,
      input: Number(item.coreaudio_device_input ?? 0) > 0,
      output: Number(item.coreaudio_device_output ?? 0) > 0,
      defaultInput: yes(item.coreaudio_default_audio_input_device),
      defaultOutput: yes(item.coreaudio_default_audio_output_device),
      defaultSystemOutput: yes(item.coreaudio_default_audio_system_device),
    });
  }
  return devices;
}

export async function audioDevices(client: MacClient): Promise<AudioDevice[]> {
  const out = await client.run("system_profiler", ["SPAudioDataType", "-json"], {
    timeoutMs: PROFILER_TIMEOUT_MS,
    maxBytes: PROFILER_MAX_BYTES,
  });
  if (out.timedOut) throw new MacError("system_profiler timed out reading audio data.");
  if (out.code !== 0) throw new MacError(`system_profiler failed: ${out.stderr.trim() || `exit ${out.code}`}`);
  return parseAudio(out.stdout);
}

export async function setAudioDevice(client: MacClient, kind: "input" | "output", name: string): Promise<void> {
  await client.requireCommand("SwitchAudioSource", "Audio device switching", "brew install switchaudio-osx");
  await runOk(client, "SwitchAudioSource", ["-t", kind, "-s", name]);
}

// ---- appearance ----

/** `defaults read -g AppleInterfaceStyle` prints `Dark` in dark mode and fails (exit 1) in light mode. */
export async function getDarkMode(client: MacClient): Promise<boolean> {
  const r = await client.run("defaults", ["read", "-g", "AppleInterfaceStyle"]);
  return r.code === 0 && r.stdout.trim().toLowerCase() === "dark";
}

// Fixed script line per choice; nothing the caller sends is placed in the script.
const DARK_MODE_VALUE = { on: "true", off: "false", toggle: "not dark mode" } as const;

/** Set (or toggle) dark mode through System Events; returns the state after the change. */
export async function setDarkMode(client: MacClient, mode: keyof typeof DARK_MODE_VALUE): Promise<boolean> {
  const out = await client.osaArgv(
    [
      'tell application "System Events"',
      "tell appearance preferences",
      `set dark mode to ${DARK_MODE_VALUE[mode]}`,
      "return dark mode",
      "end tell",
      "end tell",
    ],
    [],
  );
  return out.trim().toLowerCase() === "true";
}

// ---- power ----

export async function sleepDisplay(client: MacClient): Promise<void> {
  await runOk(client, "pmset", ["displaysleepnow"]);
}

export async function sleepMac(client: MacClient): Promise<void> {
  await runOk(client, "pmset", ["sleepnow"]);
}

type Spawn = typeof spawn;

/**
 * Keep the display (and so the Mac) awake with `caffeinate -d -t <seconds>`. The process is detached so it
 * outlives this call, but `-t` bounds it: it exits by itself when the time is up. Returns its pid.
 */
export async function keepAwake(
  seconds: number,
  spawnProcess: Spawn = spawn,
): Promise<{ pid: number; seconds: number }> {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > KEEP_AWAKE_MAX_SECONDS) {
    throw new MacError(`seconds must be a whole number from 1 to ${KEEP_AWAKE_MAX_SECONDS}.`);
  }
  return new Promise((resolve, reject) => {
    const child = spawnProcess("/usr/bin/caffeinate", ["-d", "-t", String(seconds)], {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", (e) => reject(new MacError(`Failed to start 'caffeinate': ${e.message}`)));
    child.once("spawn", () => {
      child.unref();
      resolve({ pid: child.pid as number, seconds });
    });
  });
}

const POWER_ACTION_LINE = {
  restart: 'tell application "System Events" to restart',
  shut_down: 'tell application "System Events" to shut down',
  log_out: 'tell application "System Events" to log out',
} as const;

export type PowerAction = keyof typeof POWER_ACTION_LINE;

export async function powerAction(client: MacClient, action: PowerAction): Promise<void> {
  await client.osaArgv([POWER_ACTION_LINE[action]], []);
}
