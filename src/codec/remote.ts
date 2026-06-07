import type { AppleTvKeyName } from "../bridge/types.js";

export const AppleTvRemoteKeys: Record<string, AppleTvKeyName> = {
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  select: "select",
  enter: "select",
  ok: "select",
  menu: "menu",
  back: "menu",
  topmenu: "topMenu",
  top_menu: "topMenu",
  home: "home",
  homehold: "homeHold",
  home_hold: "homeHold",
  play: "play",
  pause: "pause",
  playpause: "playPause",
  play_pause: "playPause",
  next: "next",
  previous: "previous",
  prev: "previous",
  volumeup: "volumeUp",
  volume_up: "volumeUp",
  volup: "volumeUp",
  volumedown: "volumeDown",
  volume_down: "volumeDown",
  mute: "mute",
  skipforward: "skipForward",
  skip_forward: "skipForward",
  skipbackward: "skipBackward",
  skip_backward: "skipBackward",
};

export type RemoteKeyName = AppleTvKeyName;

export function normalizeRemoteKeyName(key: string): AppleTvKeyName {
  const normalized = key.replace(/[-\s]/g, "").toLowerCase();
  const value = AppleTvRemoteKeys[normalized];
  if (!value) throw new Error(`unknown Apple TV key: ${key}`);
  return value;
}
