import { describe, expect, it } from "vitest";
import { RemoteClient } from "../src/client/RemoteClient.js";
import { createFakeAppleTvBridge } from "../src/testing/FakeAppleTvBridge.js";

describe("RemoteClient", () => {
  it("connects and sends commands", async () => {
    const bridge = createFakeAppleTvBridge();
    const client = new RemoteClient({ host: "192.168.1.20", bridge });

    await client.connect();
    await client.command("home");
    await client.text("hello");
    await client.commandDownUp("select", 0);

    expect(await client.isConnected()).toBe(true);
    expect(bridge.sent).toEqual([
      { type: "key", key: "home" },
      { type: "text", text: "hello" },
      { type: "key-down", key: "select" },
      { type: "key-up", key: "select" },
    ]);
  });
});
