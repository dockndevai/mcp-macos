import { z } from "zod";
import {
  MEDIA_PLAYERS,
  activateApp,
  controlMedia,
  getVolume,
  nowPlaying,
  quitApp,
  setAppVisible,
  setVolume,
  type MediaAction,
  type MediaPlayer,
  type VolumeChange,
} from "../mac/audio.js";
import type { ToolDef } from "./types.js";
import { jsonResult, textResult } from "./types.js";

const level = (what: string) => z.number().int().min(0).max(100).optional().describe(`${what} (0–100).`);
const appName = z.string().min(1).max(200).describe('Application name as shown in the Dock, e.g. "Safari".');

/**
 * Sound, media playback and app lifecycle tools. Reading the volume or what is playing is available
 * in every mode; changing the volume, steering a media player and activating, hiding or quitting an
 * app are reversible, scoped changes and need `read-write`. Quitting is a normal quit (the app may
 * ask about unsaved documents) — force-quitting stays with `kill_process` in admin mode.
 */
export const audioTools: ToolDef[] = [
  {
    name: "get_volume",
    capability: "read",
    config: {
      title: "Sound volume",
      description: "Return the output, input and alert volume (0–100) and whether the output is muted.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "get_volume", capability: "read" });
      return jsonResult(await getVolume(client));
    },
  },
  {
    name: "set_volume",
    capability: "write",
    config: {
      title: "Set the sound volume",
      description:
        "Set the output, input or alert volume (0–100), mute or unmute the output, or nudge the output volume " +
        "up or down with `delta`. Returns the resulting levels.",
      inputSchema: {
        output: level("Output volume"),
        input: level("Input (microphone) volume"),
        alert: level("Alert volume"),
        delta: z
          .number()
          .int()
          .min(-100)
          .max(100)
          .optional()
          .describe("Change the output volume by this many points instead (e.g. 10 or -10). Not with `output`."),
        muted: z.boolean().optional().describe("Mute (true) or unmute (false) the output."),
      },
    },
    handler: async (args, { client, policy }) => {
      const change: VolumeChange = {
        output: args.output as number | undefined,
        input: args.input as number | undefined,
        alert: args.alert as number | undefined,
        muted: args.muted as boolean | undefined,
      };
      const delta = args.delta as number | undefined;
      const { dryRun } = policy.guard({ tool: "set_volume", capability: "write" });
      if (delta !== undefined && change.output !== undefined) {
        return textResult("Give either `output` or `delta`, not both.");
      }
      if (delta === undefined && Object.values(change).every((v) => v === undefined)) {
        return textResult("Nothing to change: give `output`, `input`, `alert`, `delta` or `muted`.");
      }
      if (dryRun) return textResult(`[dry-run] Would set the volume: ${JSON.stringify({ ...change, delta })}.`);
      if (delta !== undefined) {
        const current = (await getVolume(client)).output;
        if (current === null) return textResult("The current output device has no volume control.");
        change.output = Math.max(0, Math.min(100, current + delta));
      }
      await setVolume(client, change);
      return jsonResult(await getVolume(client));
    },
  },
  {
    name: "now_playing",
    capability: "read",
    config: {
      title: "What is playing",
      description:
        "Report the state (playing / paused / stopped) and current track of Spotify and Music, for whichever " +
        "of them is open. Never launches a player. Needs Automation permission for the player.",
      inputSchema: {},
    },
    handler: async (_args, { client, policy }) => {
      policy.guard({ tool: "now_playing", capability: "read" });
      return jsonResult({ players: await nowPlaying(client) });
    },
  },
  {
    name: "control_media",
    capability: "write",
    config: {
      title: "Control media playback",
      description:
        "Play, pause, toggle, or skip to the next / previous track in Spotify or Music. With player=auto it " +
        "picks the open player that is playing (else the first open one) and never launches one; naming a " +
        "player with action=play may open it. Needs Automation permission for the player.",
      inputSchema: {
        action: z.enum(["play", "pause", "toggle", "next", "previous"]).describe("What to do."),
        player: z.enum(["auto", ...MEDIA_PLAYERS]).default("auto").describe("Which player (default: auto)."),
      },
    },
    handler: async (args, { client, policy }) => {
      const action = args.action as MediaAction;
      const player = (args.player as MediaPlayer | "auto" | undefined) ?? "auto";
      const { dryRun } = policy.guard({ tool: "control_media", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would send '${action}' to ${player === "auto" ? "the open player" : player}.`);
      return jsonResult(await controlMedia(client, action, player));
    },
  },
  {
    name: "activate_app",
    capability: "write",
    config: {
      title: "Bring an app to the front",
      description: "Activate an application (bring it to the front), launching it if it is not running.",
      inputSchema: { app: appName },
    },
    handler: async (args, { client, policy }) => {
      const app = args.app as string;
      const { dryRun } = policy.guard({ tool: "activate_app", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would activate '${app}'.`);
      return jsonResult(await activateApp(client, app));
    },
  },
  {
    name: "hide_app",
    capability: "write",
    config: {
      title: "Hide or show an app",
      description:
        "Hide a running application's windows (like ⌘H), or show them again with hidden=false. " +
        "Needs Automation permission for System Events.",
      inputSchema: {
        app: appName,
        hidden: z.boolean().default(true).describe("true hides the app (default); false shows it again."),
      },
    },
    handler: async (args, { client, policy }) => {
      const app = args.app as string;
      const hidden = (args.hidden as boolean | undefined) ?? true;
      const { dryRun } = policy.guard({ tool: "hide_app", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would ${hidden ? "hide" : "show"} '${app}'.`);
      return jsonResult(await setAppVisible(client, app, !hidden));
    },
  },
  {
    name: "quit_app",
    capability: "write",
    config: {
      title: "Quit an app",
      description:
        "Ask a running application to quit, the same as choosing Quit from its menu: the app may prompt " +
        "about unsaved documents, and nothing is force-closed (use kill_process for that). Does nothing " +
        "if the app is not running.",
      inputSchema: { app: appName },
    },
    handler: async (args, { client, policy }) => {
      const app = args.app as string;
      const { dryRun } = policy.guard({ tool: "quit_app", capability: "write" });
      if (dryRun) return textResult(`[dry-run] Would quit '${app}'.`);
      return jsonResult(await quitApp(client, app));
    },
  },
];
