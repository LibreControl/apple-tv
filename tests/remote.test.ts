import { describe, expect, it } from "vitest";
import { normalizeRemoteKeyName } from "../src/codec/remote.js";

describe("remote key normalization", () => {
  it("normalizes common aliases", () => {
    expect(normalizeRemoteKeyName("play-pause")).toBe("playPause");
    expect(normalizeRemoteKeyName("top_menu")).toBe("topMenu");
    expect(normalizeRemoteKeyName("volume-up")).toBe("volumeUp");
    expect(normalizeRemoteKeyName("assistant")).toBe("search");
    expect(normalizeRemoteKeyName("back")).toBe("menu");
    expect(normalizeRemoteKeyName("power")).toBe("power");
  });
});
