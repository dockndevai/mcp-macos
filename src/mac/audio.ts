import { MacError, type MacClient } from "./client.js";

/** Sound levels as macOS reports them (0–100). A level is `null` when the device has no such control. */
export interface VolumeSettings {
  output: number | null;
  input: number | null;
  alert: number | null;
  muted: boolean | null;
}

export interface VolumeChange {
  output?: number;
  input?: number;
  alert?: number;
  muted?: boolean;
}

/**
 * Parse the record printed by `get volume settings`, e.g.
 * `output volume:50, input volume:75, alert volume:100, output muted:false`.
 * Devices without a software control (some HDMI / USB outputs) report `missing value`.
 */
export function parseVolumeSettings(text: string): VolumeSettings {
  const level = (label: string): number | null => {
    const m = text.match(new RegExp(`${label}:\\s*(\\d+)`));
    return m ? Number(m[1]) : null;
  };
  const muted = text.match(/output muted:\s*(true|false)/);
  return {
    output: level("output volume"),
    input: level("input volume"),
    alert: level("alert volume"),
    muted: muted ? muted[1] === "true" : null,
  };
}

export async function getVolume(client: MacClient): Promise<VolumeSettings> {
  return parseVolumeSettings(await client.osa("get volume settings"));
}

const clampLevel = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/**
 * Apply the given levels. Each level reaches the script as an argv item and is coerced to an
 * integer there; the mute state is one of two fixed script lines.
 */
export async function setVolume(client: MacClient, change: VolumeChange): Promise<void> {
  const lines: string[] = [];
  const argv: string[] = [];
  const level = (kind: "output" | "input" | "alert", value: number | undefined) => {
    if (value === undefined) return;
    argv.push(String(clampLevel(value)));
    lines.push(`set volume ${kind} volume ((item ${argv.length} of argv) as integer)`);
  };
  level("output", change.output);
  level("input", change.input);
  level("alert", change.alert);
  if (change.muted !== undefined) lines.push(`set volume output muted ${change.muted ? "true" : "false"}`);
  if (lines.length === 0) throw new MacError("Nothing to change: give a level or a mute state.");
  await client.osaArgv(["on run argv", ...lines, "end run"], argv);
}

// ---- media players ----

export const MEDIA_PLAYERS = ["Spotify", "Music"] as const;
export type MediaPlayer = (typeof MEDIA_PLAYERS)[number];
export type MediaAction = "play" | "pause" | "toggle" | "next" | "previous";

export interface PlayerStatus {
  player: MediaPlayer;
  state: string;
  track?: { name?: string; artist?: string; album?: string; durationSeconds?: number; positionSeconds?: number };
}

/**
 * Shared JXA prelude. A player is only ever addressed after `running()` says it is open, so asking
 * what is playing never launches Music or Spotify as a side effect. Player names are checked against
 * a fixed list inside the script as well.
 */
const PLAYER_PRELUDE = `
var KNOWN = ["Spotify", "Music"];
function isRunning(name) {
  try { return Application(name).running(); } catch (e) { return false; }
}
function attempt(fn) {
  try { var v = fn(); return v === null || v === undefined ? undefined : v; } catch (e) { return undefined; }
}
function status(name) {
  var app = Application(name);
  var out = { player: name, state: String(attempt(function () { return app.playerState(); }) || "unknown") };
  var track = attempt(function () { return app.currentTrack; });
  var title = track && attempt(function () { return track.name(); });
  if (title) {
    var duration = attempt(function () { return track.duration(); });
    // Spotify reports the duration in milliseconds, Music in seconds.
    if (typeof duration === "number" && name === "Spotify") duration = duration / 1000;
    out.track = {
      name: title,
      artist: attempt(function () { return track.artist(); }),
      album: attempt(function () { return track.album(); }),
      durationSeconds: typeof duration === "number" ? Math.round(duration) : undefined,
      positionSeconds: (function () {
        var p = attempt(function () { return app.playerPosition(); });
        return typeof p === "number" ? Math.round(p) : undefined;
      })(),
    };
  }
  return out;
}
`;

const NOW_PLAYING_SCRIPT = `${PLAYER_PRELUDE}
function run(argv) {
  return JSON.stringify(KNOWN.filter(isRunning).map(status));
}
`;

const CONTROL_SCRIPT = `${PLAYER_PRELUDE}
function run(argv) {
  var wanted = argv[0], action = argv[1];
  var target;
  if (wanted === "auto") {
    var open = KNOWN.filter(isRunning);
    if (open.length === 0) return JSON.stringify({ error: "No supported media player (Spotify, Music) is running." });
    var playing = open.filter(function (n) { return status(n).state === "playing"; });
    target = playing.length ? playing[0] : open[0];
  } else {
    if (KNOWN.indexOf(wanted) === -1) return JSON.stringify({ error: "Unknown player." });
    target = wanted;
    // Starting playback may open the player; every other action needs it to be running already.
    if (!isRunning(target) && action !== "play") return JSON.stringify({ error: target + " is not running." });
  }
  var app = Application(target);
  if (action === "play") app.play();
  else if (action === "pause") app.pause();
  else if (action === "toggle") app.playpause();
  else if (action === "next") app.nextTrack();
  else if (action === "previous") app.previousTrack();
  else return JSON.stringify({ error: "Unknown action." });
  delay(0.3);
  return JSON.stringify(status(target));
}
`;

/** Parse a JSON reply from one of our JXA scripts; `{ error }` becomes a MacError. */
function parseReply<T>(raw: string): T {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new MacError(`Unexpected reply from osascript: ${raw.slice(0, 200)}`);
  }
  if (value && typeof value === "object" && "error" in value) {
    throw new MacError(String((value as { error: unknown }).error));
  }
  return value as T;
}

/** State and current track of every supported player that is open (empty when none is). */
export async function nowPlaying(client: MacClient): Promise<PlayerStatus[]> {
  return parseReply<PlayerStatus[]>(await client.jxaArgv(NOW_PLAYING_SCRIPT, [], 12_000));
}

export async function controlMedia(
  client: MacClient,
  action: MediaAction,
  player: MediaPlayer | "auto",
): Promise<PlayerStatus> {
  return parseReply<PlayerStatus>(await client.jxaArgv(CONTROL_SCRIPT, [player, action], 15_000));
}

// ---- app lifecycle ----

const ACTIVATE_SCRIPT = `
function run(argv) {
  var app;
  try { app = Application(argv[0]); } catch (e) { return JSON.stringify({ error: "No application named '" + argv[0] + "'." }); }
  app.activate();
  return JSON.stringify({ activated: argv[0] });
}
`;

// Hiding goes through System Events, which sees the process even when the app is not scriptable.
const VISIBILITY_SCRIPT = `
function run(argv) {
  var procs = Application("System Events").applicationProcesses.whose({ name: argv[0] });
  if (procs.length === 0) return JSON.stringify({ error: "'" + argv[0] + "' is not running." });
  procs[0].visible = argv[1] === "show";
  return JSON.stringify({ app: argv[0], visible: argv[1] === "show" });
}
`;

// A normal quit: the app gets the chance to ask about unsaved documents. Never launches the app.
const QUIT_SCRIPT = `
function run(argv) {
  var app;
  try { app = Application(argv[0]); } catch (e) { return JSON.stringify({ error: "No application named '" + argv[0] + "'." }); }
  if (!app.running()) return JSON.stringify({ app: argv[0], wasRunning: false, quit: false });
  try { app.quit(); } catch (e) { return JSON.stringify({ error: "'" + argv[0] + "' did not quit: " + e.message }); }
  return JSON.stringify({ app: argv[0], wasRunning: true, quit: true });
}
`;

export async function activateApp(client: MacClient, app: string): Promise<{ activated: string }> {
  return parseReply(await client.jxaArgv(ACTIVATE_SCRIPT, [app], 15_000));
}

export async function setAppVisible(
  client: MacClient,
  app: string,
  visible: boolean,
): Promise<{ app: string; visible: boolean }> {
  return parseReply(await client.jxaArgv(VISIBILITY_SCRIPT, [app, visible ? "show" : "hide"], 12_000));
}

export async function quitApp(
  client: MacClient,
  app: string,
): Promise<{ app: string; wasRunning: boolean; quit: boolean }> {
  return parseReply(await client.jxaArgv(QUIT_SCRIPT, [app], 20_000));
}
