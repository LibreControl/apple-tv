import { describe, expect, it } from "vitest";
import { discoverAppleTv } from "../src/discovery/mdns.js";
import { createFakeAppleTvBridge } from "../src/testing/FakeAppleTvBridge.js";

describe("discoverAppleTv", () => {
  it("returns Apple TV devices from the bridge", async () => {
    const bridge = createFakeAppleTvBridge();
    const devices = await discoverAppleTv({}, bridge);

    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ name: "Living Room", host: "192.168.1.20" });
  });
});
