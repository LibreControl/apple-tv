import { describe, expect, it } from "vitest";
import { PairingClient } from "../src/client/PairingClient.js";
import { createFakeAppleTvBridge } from "../src/testing/FakeAppleTvBridge.js";

describe("PairingClient", () => {
  it("pairs with the fake bridge", async () => {
    const bridge = createFakeAppleTvBridge({ pairingCode: "1234" });
    const client = new PairingClient({ host: "192.168.1.20", bridge });

    const handshake = await client.start();
    const result = await client.submitCode("1234");

    expect(handshake.protocols).toEqual(["airplay", "companion"]);
    expect(result).toMatchObject({ paired: true, status: "ok" });
  });

  it("rejects invalid codes", async () => {
    const bridge = createFakeAppleTvBridge({ pairingCode: "1234" });
    const client = new PairingClient({ host: "192.168.1.20", bridge });

    await client.start();
    const result = await client.submitCode("0000");

    expect(result).toMatchObject({ paired: false, status: "bad-pin" });
  });
});
