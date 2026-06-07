import { describe, expect, it } from "vitest";
import { AppleTvAdapter, createAppleTv } from "../src/adapter/AppleTvAdapter.js";

describe("AppleTvAdapter", () => {
  it("creates Apple TV device facades", () => {
    const adapter = new AppleTvAdapter();
    const device = adapter.createDevice({ host: "192.168.1.10", name: "Living Room" });

    expect(adapter.id).toBe("apple-tv");
    expect(device.id).toBe("192.168.1.10");
    expect(device.name).toBe("Living Room");
  });

  it("creates devices from the convenience factory", () => {
    const device = createAppleTv({ host: "192.168.1.11" });

    expect(device.name).toBe("Apple TV 192.168.1.11");
  });
});
