import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { Confirmer } from "../src/elicit.js";
import type { GuardClient } from "../src/guard.js";
import { MacClient, MacError, type ExecResult } from "../src/mac/client.js";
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
  parseAudio,
  parseBattery,
  parseBluetooth,
  parseDf,
  parseHardwarePorts,
  parseSsid,
  parseWifiPower,
  powerAction,
  setAudioDevice,
  setBluetooth,
  setDarkMode,
  setWifi,
  volumeMountPoint,
} from "../src/mac/system.js";
import { PolicyError, SecurityPolicy, type SecurityConfig } from "../src/security.js";
import { systemTools } from "../src/tools/system.js";
import type { ToolContext } from "../src/tools/types.js";

const limits = { maxFileBytes: 1_000, maxOutputBytes: 1_000, commandTimeoutMs: 1_000 };

type Reply = (command: string, args: string[]) => Partial<ExecResult>;

/** A MacClient whose process runner is replaced, so no real program is started. */
class FakeClient extends MacClient {
  calls: Array<{ command: string; args: string[] }> = [];
  constructor(private readonly reply: Reply = () => ({})) {
    super(limits);
  }
  override run(command: string, args: string[]): Promise<ExecResult> {
    this.calls.push({ command, args });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...this.reply(command, args) });
  }
}

function makePolicy(overrides: Partial<SecurityConfig> = {}): SecurityPolicy {
  return new SecurityPolicy({
    mode: "admin",
    pathAllowlist: [],
    protectedPaths: [],
    allowExec: true,
    commandAllowlist: [],
    allowDelete: false,
    allowInput: false,
    dryRun: false,
    auditLog: false,
    requireHumanApproval: false,
    ...overrides,
  });
}

function makeCtx(client: MacClient, policy: SecurityPolicy, approved = true): ToolContext {
  const confirm = {
    confirm: async () => (approved ? { approved: true } : { approved: false, reason: "declined by the user" }),
  } as unknown as Confirmer;
  const guard = { enforce: async () => undefined } as unknown as GuardClient;
  return { client, policy, confirm, guard };
}

const tool = (name: string) => {
  const t = systemTools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

const DF = `Filesystem       1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1     488245288  11000000 200000000     6%    /
devfs                    200       200         0   100%    /dev
/dev/disk3s5       488245288 250000000 200000000    56%    /System/Volumes/Data
map auto_home              0         0         0   100%    /System/Volumes/Data/home
/dev/disk5s1       976490576 100000000 876490576    11%    /Volumes/Backup Drive
//guest@nas.local/share 1000000 400000 600000    40%    /Volumes/share
`;

describe("parseBattery", () => {
  it("parses a discharging battery with a time estimate", () => {
    const text = `Now drawing from 'Battery Power'
 -InternalBattery-0 (id=1234567)\t85%; discharging; 4:12 remaining present: true
`;
    expect(parseBattery(text)).toEqual({
      present: true,
      source: "battery",
      percent: 85,
      state: "discharging",
      minutesRemaining: 252,
    });
  });

  it("parses charging on AC and a missing estimate", () => {
    const text = `Now drawing from 'AC Power'
 -InternalBattery-0 (id=1234567)\t42%; charging; (no estimate) present: true
`;
    expect(parseBattery(text)).toMatchObject({ source: "ac", percent: 42, state: "charging", minutesRemaining: null });
  });

  it("parses charged and not-charging states", () => {
    const charged = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n";
    expect(parseBattery(charged)).toMatchObject({ state: "charged", minutesRemaining: 0 });
    const held = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; AC attached; not charging present: true\n";
    expect(parseBattery(held)).toMatchObject({ percent: 80, state: "not_charging", minutesRemaining: null });
  });

  it("reports no battery on a desktop", () => {
    expect(parseBattery("Now drawing from 'AC Power'\n")).toEqual({ present: false });
  });

  it("ignores a battery slot that is not present", () => {
    const text = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t0%; charging; (no estimate) present: false\n";
    expect(parseBattery(text)).toEqual({ present: false });
  });
});

describe("disk parsing and usage", () => {
  it("converts blocks to bytes and keeps names with spaces", () => {
    const rows = parseDf(DF);
    expect(rows[0]).toEqual({
      filesystem: "/dev/disk3s1s1",
      sizeBytes: 488245288 * 1024,
      usedBytes: 11000000 * 1024,
      availableBytes: 200000000 * 1024,
      percentUsed: 6,
      mountPoint: "/",
    });
    expect(rows.map((r) => r.mountPoint)).toContain("/Volumes/Backup Drive");
    expect(rows.find((r) => r.mountPoint === "/Volumes/share")?.filesystem).toBe("//guest@nas.local/share");
  });

  it("defaults to real volumes and includes everything with all", async () => {
    const c = new FakeClient(() => ({ stdout: DF }));
    expect((await diskUsage(c, false)).map((r) => r.mountPoint)).toEqual([
      "/",
      "/System/Volumes/Data",
      "/Volumes/Backup Drive",
      "/Volumes/share",
    ]);
    expect(await diskUsage(c, true)).toHaveLength(6);
    expect(c.calls[0]).toEqual({ command: "df", args: ["-kP"] });
  });

  it("lists the boot volume and /Volumes children, marking which can be ejected", async () => {
    const vols = await listVolumes(new FakeClient(() => ({ stdout: DF })));
    expect(vols.map((v) => [v.name, v.mountPoint, v.boot, v.ejectable])).toEqual([
      ["Boot volume", "/", true, false],
      ["Backup Drive", "/Volumes/Backup Drive", false, true],
      ["share", "/Volumes/share", false, true],
    ]);
  });
});

describe("eject", () => {
  it("accepts only a mount point directly under /Volumes", () => {
    expect(volumeMountPoint("/Volumes/Backup")).toBe("/Volumes/Backup");
    for (const bad of ["/", "/Volumes", "/Volumes/Backup/Photos", "/Users/me", "/private/Volumes/x"]) {
      expect(() => volumeMountPoint(bad)).toThrow(MacError);
    }
  });

  it("runs diskutil with the mount point as one argv entry", async () => {
    const c = new FakeClient((cmd) => (cmd === "df" ? { stdout: DF } : {}));
    await ejectVolume(c, "/Volumes/Backup Drive");
    expect(c.calls.at(-1)).toEqual({ command: "diskutil", args: ["eject", "/Volumes/Backup Drive"] });
  });

  it("refuses a path that is not currently mounted", async () => {
    const c = new FakeClient(() => ({ stdout: DF }));
    await expect(ejectVolume(c, "/Volumes/Gone")).rejects.toThrow(/not a mounted volume/);
    expect(c.calls.some((x) => x.command === "diskutil")).toBe(false);
  });

  it("surfaces a busy volume as an error", async () => {
    const c = new FakeClient((cmd) =>
      cmd === "df" ? { stdout: DF } : { code: 1, stderr: "Volume Backup Drive failed to unmount: dissented by PID 42" },
    );
    await expect(ejectVolume(c, "/Volumes/Backup Drive")).rejects.toThrow(/failed to unmount/);
  });
});

describe("network parsing", () => {
  const PORTS = `
Hardware Port: Ethernet Adapter (en4)
Device: en4
Ethernet Address: 00:11:22:33:44:55

Hardware Port: Wi-Fi
Device: en0
Ethernet Address: aa:bb:cc:dd:ee:ff

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: N/A

VLAN Configurations
===================
`;

  it("parses hardware ports", () => {
    expect(parseHardwarePorts(PORTS)).toEqual([
      { port: "Ethernet Adapter (en4)", device: "en4", mac: "00:11:22:33:44:55" },
      { port: "Wi-Fi", device: "en0", mac: "aa:bb:cc:dd:ee:ff" },
      { port: "Thunderbolt Bridge", device: "bridge0", mac: null },
    ]);
  });

  it("parses Wi-Fi power", () => {
    expect(parseWifiPower("Wi-Fi Power (en0): On\n")).toBe(true);
    expect(parseWifiPower("Wi-Fi Power (en0): Off\n")).toBe(false);
    expect(parseWifiPower("garbage")).toBeNull();
  });

  it("returns the SSID only when macOS really gave one", () => {
    expect(parseSsid("Current Wi-Fi Network: Example Net\n")).toBe("Example Net");
    expect(parseSsid("You are not associated with an AirPort network.\n")).toBeNull();
    expect(parseSsid("Current Wi-Fi Network: <redacted>\n")).toBeNull();
  });

  const interfaces = {
    lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    en0: [{ address: "192.0.2.10", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.0.2.10/24" }],
  } as const;

  const netClient = () =>
    new FakeClient((cmd, args) => {
      if (args[0] === "-listallhardwareports") return { stdout: PORTS };
      if (args[0] === "-getairportpower") return { stdout: "Wi-Fi Power (en0): On\n" };
      if (args[0] === "-getairportnetwork") return { stdout: "You are not associated with an AirPort network.\n" };
      return {};
    });

  it("hides internal interfaces and MAC addresses by default", async () => {
    const info = await networkInfo(netClient(), {
      includeInternal: false,
      includeMac: false,
      interfaces: interfaces as never,
    });
    expect(info.interfaces).toEqual([
      { name: "en0", addresses: [{ address: "192.0.2.10", family: "IPv4", netmask: "255.255.255.0" }] },
    ]);
    expect(info.hardwarePorts[1]).toEqual({ port: "Wi-Fi", device: "en0" });
    expect(info.wifi).toEqual({ device: "en0", power: true, ssid: null });
    expect(JSON.stringify(info)).not.toMatch(/aa:bb|00:11/);
  });

  it("adds internal interfaces and MACs when asked", async () => {
    const info = await networkInfo(netClient(), { includeInternal: true, includeMac: true, interfaces: interfaces as never });
    expect(info.interfaces.map((i) => i.name)).toEqual(["lo0", "en0"]);
    expect(info.interfaces[1].mac).toBe("aa:bb:cc:dd:ee:ff");
    expect(info.hardwarePorts[1].mac).toBe("aa:bb:cc:dd:ee:ff");
  });

  it("does not ask for the SSID while Wi-Fi is off", async () => {
    const c = new FakeClient((cmd, args) =>
      args[0] === "-listallhardwareports"
        ? { stdout: PORTS }
        : args[0] === "-getairportpower"
          ? { stdout: "Wi-Fi Power (en0): Off\n" }
          : {},
    );
    const info = await networkInfo(c, { includeInternal: false, includeMac: false, interfaces: {} });
    expect(info.wifi).toEqual({ device: "en0", power: false, ssid: null });
    expect(c.calls.some((x) => x.args[0] === "-getairportnetwork")).toBe(false);
  });

  it("turns Wi-Fi on the Wi-Fi device found in the hardware ports", async () => {
    const c = netClient();
    expect(await setWifi(c, false)).toBe("en0");
    expect(c.calls.at(-1)).toEqual({ command: "networksetup", args: ["-setairportpower", "en0", "off"] });
  });

  it("fails when there is no Wi-Fi port", async () => {
    await expect(setWifi(new FakeClient(() => ({ stdout: "Hardware Port: Ethernet\nDevice: en4\n" })), true)).rejects.toThrow(
      /No Wi-Fi hardware port/,
    );
  });

  it("treats an error printed by networksetup as a failure", async () => {
    const c = new FakeClient((cmd, args) =>
      args[0] === "-listallhardwareports" ? { stdout: PORTS } : { stdout: "Error: not authorized\n" },
    );
    await expect(setWifi(c, true)).rejects.toThrow(/not authorized/);
  });
});

describe("Bluetooth", () => {
  const JSON_OK = JSON.stringify({
    SPBluetoothDataType: [
      {
        controller_properties: { controller_state: "attrib_on", controller_address: "AA:BB:CC:DD:EE:FF" },
        device_connected: [{ "Example Headphones": { device_address: "11:22:33:44:55:66", device_minorType: "Headphones" } }],
        device_not_connected: [{ "Example Keyboard": { device_address: "11:22:33:44:55:77" } }],
      },
    ],
  });

  it("parses power and devices without addresses", () => {
    const s = parseBluetooth(JSON_OK);
    expect(s).toEqual({
      available: true,
      power: "on",
      devices: [
        { name: "Example Headphones", connected: true, type: "Headphones" },
        { name: "Example Keyboard", connected: false, type: null },
      ],
    });
    expect(JSON.stringify(s)).not.toMatch(/11:22|AA:BB/);
  });

  it("reports an off controller and a Mac without one", () => {
    expect(parseBluetooth('{"SPBluetoothDataType":[{"controller_properties":{"controller_state":"attrib_off"}}]}')).toMatchObject({
      available: true,
      power: "off",
      devices: [],
    });
    expect(parseBluetooth('{"SPBluetoothDataType":[{}]}')).toEqual({ available: false });
  });

  it("rejects unreadable output", () => {
    expect(() => parseBluetooth("{ not json")).toThrow(MacError);
  });

  it("reads through system_profiler and fails on a non-zero exit", async () => {
    const c = new FakeClient(() => ({ stdout: JSON_OK }));
    expect((await bluetoothStatus(c)).power).toBe("on");
    expect(c.calls[0]).toEqual({ command: "system_profiler", args: ["SPBluetoothDataType", "-json"] });
    await expect(bluetoothStatus(new FakeClient(() => ({ code: 1, stderr: "boom" })))).rejects.toThrow(/boom/);
  });

  it("needs blueutil to switch it, and passes 1 or 0", async () => {
    await expect(setBluetooth(new FakeClient(() => ({ code: 1 })), true)).rejects.toThrow(
      "Bluetooth control needs `blueutil`. Install it with: brew install blueutil",
    );
    const c = new FakeClient(() => ({ stdout: "/opt/homebrew/bin/blueutil\n" }));
    await setBluetooth(c, false);
    expect(c.calls.at(-1)).toEqual({ command: "blueutil", args: ["--power", "0"] });
  });
});

describe("audio", () => {
  const AUDIO = JSON.stringify({
    SPAudioDataType: [
      {
        _name: "coreaudio_device",
        _items: [
          {
            _name: "Example Speakers",
            coreaudio_device_output: 2,
            coreaudio_device_transport: "coreaudio_device_type_builtin",
            coreaudio_default_audio_output_device: "spaudio_yes",
            coreaudio_default_audio_system_device: "spaudio_yes",
          },
          {
            _name: "Example Mic",
            coreaudio_device_input: 1,
            coreaudio_device_transport: "coreaudio_device_type_usb",
            coreaudio_default_audio_input_device: "spaudio_yes",
          },
        ],
      },
    ],
  });

  it("parses devices and the defaults", () => {
    expect(parseAudio(AUDIO)).toEqual([
      {
        name: "Example Speakers",
        transport: "builtin",
        input: false,
        output: true,
        defaultInput: false,
        defaultOutput: true,
        defaultSystemOutput: true,
      },
      {
        name: "Example Mic",
        transport: "usb",
        input: true,
        output: false,
        defaultInput: true,
        defaultOutput: false,
        defaultSystemOutput: false,
      },
    ]);
    expect(parseAudio('{"SPAudioDataType":[{"_items":[]}]}')).toEqual([]);
  });

  it("reads through system_profiler", async () => {
    const c = new FakeClient(() => ({ stdout: AUDIO }));
    expect(await audioDevices(c)).toHaveLength(2);
    expect(c.calls[0]).toEqual({ command: "system_profiler", args: ["SPAudioDataType", "-json"] });
  });

  it("switches through SwitchAudioSource with the name as one argv entry", async () => {
    await expect(setAudioDevice(new FakeClient(() => ({ code: 1 })), "output", "x")).rejects.toThrow(
      "Audio device switching needs `SwitchAudioSource`. Install it with: brew install switchaudio-osx",
    );
    const c = new FakeClient(() => ({ stdout: "/opt/homebrew/bin/SwitchAudioSource\n" }));
    await setAudioDevice(c, "input", '"; rm -rf ~ #');
    expect(c.calls.at(-1)).toEqual({ command: "SwitchAudioSource", args: ["-t", "input", "-s", '"; rm -rf ~ #'] });
  });
});

describe("appearance", () => {
  it("reads dark mode from defaults; exit 1 means light", async () => {
    const dark = new FakeClient(() => ({ stdout: "Dark\n" }));
    expect(await getDarkMode(dark)).toBe(true);
    expect(dark.calls[0]).toEqual({ command: "defaults", args: ["read", "-g", "AppleInterfaceStyle"] });
    const light = new FakeClient(() => ({ code: 1, stderr: "The domain/default pair ... does not exist" }));
    expect(await getDarkMode(light)).toBe(false);
  });

  it("sets dark mode from a fixed map into the script, with nothing in argv", async () => {
    for (const [mode, expr] of [["on", "true"], ["off", "false"], ["toggle", "not dark mode"]] as const) {
      const c = new FakeClient(() => ({ stdout: "true\n" }));
      expect(await setDarkMode(c, mode)).toBe(true);
      const { command, args } = c.calls[0];
      expect(command).toBe("osascript");
      expect(args).toContain(`set dark mode to ${expr}`);
      expect(args.slice(args.indexOf("--") + 1)).toEqual([]);
    }
  });
});

describe("power", () => {
  it("maps each action to a fixed System Events line", async () => {
    for (const [action, line] of [
      ["restart", 'tell application "System Events" to restart'],
      ["shut_down", 'tell application "System Events" to shut down'],
      ["log_out", 'tell application "System Events" to log out'],
    ] as const) {
      const c = new FakeClient();
      await powerAction(c, action);
      expect(c.calls[0]).toEqual({ command: "osascript", args: ["-e", line, "--"] });
    }
  });

  it("reads battery through pmset", async () => {
    const c = new FakeClient(() => ({ stdout: "Now drawing from 'AC Power'\n" }));
    expect(await batteryStatus(c)).toEqual({ present: false });
    expect(c.calls[0]).toEqual({ command: "pmset", args: ["-g", "batt"] });
  });
});

describe("keepAwake", () => {
  function fakeSpawn(outcome: "spawn" | "error") {
    const seen: { command?: string; args?: string[]; options?: Record<string, unknown>; unref: boolean } = { unref: false };
    const spawnFn = ((command: string, args: string[], options: Record<string, unknown>) => {
      const child = Object.assign(new EventEmitter(), { pid: 4242, unref: () => (seen.unref = true) });
      Object.assign(seen, { command, args, options });
      queueMicrotask(() => (outcome === "spawn" ? child.emit("spawn") : child.emit("error", new Error("EPERM"))));
      return child;
    }) as never;
    return { seen, spawnFn };
  }

  it("starts a detached, time-bounded caffeinate and returns its pid", async () => {
    const { seen, spawnFn } = fakeSpawn("spawn");
    expect(await keepAwake(600, spawnFn)).toEqual({ pid: 4242, seconds: 600 });
    expect(seen.command).toBe("/usr/bin/caffeinate");
    expect(seen.args).toEqual(["-d", "-t", "600"]);
    expect(seen.options).toMatchObject({ detached: true, stdio: "ignore" });
    expect(seen.unref).toBe(true);
  });

  it("refuses zero, fractional and over-long durations without spawning", async () => {
    const { seen, spawnFn } = fakeSpawn("spawn");
    for (const bad of [0, -5, 1.5, KEEP_AWAKE_MAX_SECONDS + 1, Number.NaN]) {
      await expect(keepAwake(bad, spawnFn)).rejects.toThrow(MacError);
    }
    expect(seen.command).toBeUndefined();
  });

  it("reports a spawn failure", async () => {
    await expect(keepAwake(60, fakeSpawn("error").spawnFn)).rejects.toThrow(/Failed to start 'caffeinate'/);
  });
});

describe("tool definitions", () => {
  const expected: Record<string, "read" | "write" | "admin"> = {
    battery_status: "read",
    disk_usage: "read",
    list_volumes: "read",
    network_info: "read",
    get_appearance: "read",
    bluetooth_status: "read",
    audio_devices: "read",
    set_dark_mode: "write",
    set_wifi: "write",
    set_bluetooth: "write",
    set_audio_device: "write",
    sleep_display: "write",
    sleep_mac: "write",
    keep_awake: "write",
    eject_volume: "write",
    power_action: "admin",
  };

  it("declares the intended capability, with unique names", () => {
    expect(Object.fromEntries(systemTools.map((t) => [t.name, t.capability]))).toEqual(expected);
  });

  it("marks only power_action destructive among the write/admin tools", () => {
    expect(systemTools.filter((t) => t.destructive).map((t) => t.name)).toEqual(["power_action"]);
  });

  it("refuses write tools in read-only mode and admin tools without MACOS_ALLOW_EXEC", async () => {
    const c = new FakeClient();
    await expect(tool("set_wifi").handler({ state: "off" }, makeCtx(c, makePolicy({ mode: "read-only" })))).rejects.toThrow(
      PolicyError,
    );
    await expect(
      tool("power_action").handler({ action: "restart" }, makeCtx(c, makePolicy({ allowExec: false }))),
    ).rejects.toThrow(/MACOS_ALLOW_EXEC/);
    await expect(
      tool("power_action").handler({ action: "restart" }, makeCtx(c, makePolicy({ mode: "read-write" }))),
    ).rejects.toThrow(PolicyError);
    expect(c.calls).toEqual([]);
  });

  it("honours dry-run for every non-read tool without touching the machine", async () => {
    const c = new FakeClient();
    const ctx = makeCtx(c, makePolicy({ dryRun: true }));
    const inputs: Record<string, Record<string, unknown>> = {
      set_dark_mode: { mode: "toggle" },
      set_wifi: { state: "on" },
      set_bluetooth: { state: "off" },
      set_audio_device: { kind: "output", name: "Example Speakers" },
      sleep_display: {},
      sleep_mac: {},
      keep_awake: { seconds: 60 },
      eject_volume: { path: "/Volumes/Backup" },
      power_action: { action: "shut_down" },
    };
    for (const [name, args] of Object.entries(inputs)) {
      const r = await tool(name).handler(args, ctx);
      expect((r.content[0] as { text: string }).text).toMatch(/^\[dry-run\]/);
    }
    expect(c.calls).toEqual([]);
  });

  it("asks the human before power_action and stops when declined", async () => {
    const c = new FakeClient();
    const r = await tool("power_action").handler({ action: "restart" }, makeCtx(c, makePolicy(), false));
    expect((r.content[0] as { text: string }).text).toBe("Power action cancelled — declined by the user.");
    expect(c.calls).toEqual([]);
    await tool("power_action").handler({ action: "log_out" }, makeCtx(c, makePolicy(), true));
    expect(c.calls).toHaveLength(1);
  });

  it("eject_volume refuses paths outside the allowlist, outside /Volumes and the boot volume", async () => {
    const c = new FakeClient(() => ({ stdout: DF }));
    await expect(
      tool("eject_volume").handler({ path: "/Volumes" }, makeCtx(c, makePolicy({ pathAllowlist: ["/tmp"] }))),
    ).rejects.toThrow(/allowlist/);
    await expect(tool("eject_volume").handler({ path: "/" }, makeCtx(c, makePolicy()))).rejects.toThrow(/boot volume/);
    await expect(tool("eject_volume").handler({ path: "/tmp" }, makeCtx(c, makePolicy()))).rejects.toThrow(MacError);
    expect(c.calls).toEqual([]);
  });

  it("caps list sizes through the tool limit", async () => {
    const many = Array.from({ length: 5 }, (_, i) => `/dev/d${i}  100  50  50  50%  /Volumes/V${i}`).join("\n");
    const c = new FakeClient(() => ({ stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n${many}\n` }));
    const r = await tool("disk_usage").handler({ limit: 2 }, makeCtx(c, makePolicy({ mode: "read-only" })));
    expect(JSON.parse((r.content[0] as { text: string }).text).volumes).toHaveLength(2);
  });
});
