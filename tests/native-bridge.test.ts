import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppleTvAdapter, createAppleTv } from "../src/adapter/AppleTvAdapter.js";
import { RemoteClient } from "../src/client/RemoteClient.js";
import { NativeAppleTvBridge } from "../src/bridge/NativeAppleTvBridge.js";
import { AppleTvPeer } from "./helpers/apple-tv-peer.js";

// Only discovery is replaced. Auth, bridge, TCP framing, encryption, codecs and
// public adapter/client are the production implementations, using ephemeral ports.
const discovery = vi.hoisted(() => ({ device: {}, resolve: vi.fn(), discover: vi.fn() }));
vi.mock("../src/discovery/native.js", () => ({
  resolveDevice: async (...args: unknown[]) => {
    discovery.resolve(...args);
    return discovery.device;
  },
  discoverDevices: async (...args: unknown[]) => {
    discovery.discover(...args);
    return [discovery.device];
  },
}));

let peer: AppleTvPeer;
const closeClients: Array<() => Promise<void>> = [];
beforeEach(async () => {
  vi.clearAllMocks();
  peer = new AppleTvPeer();
  discovery.device = await peer.start();
});
afterEach(async () => {
  try {
    for (const close of closeClients.splice(0).reverse()) await close();
  } finally {
    await peer.stop();
  }
  expect(peer.errors).toEqual([]);
});

async function remote() {
  const client = new RemoteClient({ host: "127.0.0.1", credentials: peer.credentials });
  closeClients.push(() => client.close());
  await client.connect();
  await peer.until(() => peer.sessions.at(-1)?.initialization.length === 7);
  return client;
}

describe("authenticated Apple TV behavioral regressions", () => {
  it("pairs fresh over AirPlay HTTP and Companion TCP, then reconnects with saved credentials", async () => {
    const transport = {
      mdnsAddress: "127.0.0.1",
      mdnsPort: 15353,
      networkInterfaces: ["127.0.0.1"],
    };
    const bridge = new NativeAppleTvBridge(transport);
    await bridge.discover({ timeoutMs: 100 });
    expect(discovery.discover).toHaveBeenCalledWith(100, transport);
    const device = createAppleTv({ host: "127.0.0.1", bridge });
    closeClients.push(() => device.disconnect());
    const pairing = await device.startPairing();
    closeClients.push(() => pairing.close());
    expect(pairing.protocols).toEqual(["airplay", "companion"]);
    expect(discovery.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ host: "127.0.0.1" }),
      transport,
    );
    expect(await pairing.submitCode("1234")).toMatchObject({
      paired: false,
      status: "awaiting-next-pin",
      nextProtocol: "companion",
    });
    expect(device.getCredentials()).toBeUndefined();
    const result = await pairing.submitCode("1234");
    expect(result).toMatchObject({ paired: true, status: "ok" });
    const credentials = device.getCredentials();
    expect(credentials?.airplay).toBeTruthy();
    expect(credentials?.companion).toBeTruthy();
    expect(credentials?.airplay).not.toBe(credentials?.companion);
    await device.connect();
    expect(discovery.resolve).toHaveBeenCalledTimes(2);
    expect(discovery.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ host: "127.0.0.1" }),
      transport,
    );
    await device.sendKey("home");
    await device.disconnect();
    const saved = new AppleTvAdapter().createDevice({ host: "127.0.0.1", credentials });
    closeClients.push(() => saved.disconnect());
    await saved.connect();
    await saved.sendKey("right");
    await saved.sendKey("ok");
    expect(peer.state).toMatchObject({ cursor: 1, screen: "photos", activations: 1 });
    const authenticated = peer.sessions.filter((session) => session.authenticated);
    expect(authenticated).toHaveLength(2);
    for (const session of authenticated) {
      expect(session.initialization).toHaveLength(7);
      expect(session.received).toBeGreaterThan(8n);
      expect(session.sent).toBeGreaterThan(6n);
      expect(session.held.size).toBe(0);
    }
  });

  it("rejects a wrong second PIN without retaining partial pairing credentials", async () => {
    const device = createAppleTv({ host: "127.0.0.1" });
    const pairing = await device.startPairing();
    closeClients.push(() => pairing.close());
    await pairing.submitCode("1234");
    expect(await pairing.submitCode("9999")).toMatchObject({
      paired: false,
      status: "bad-pin",
      currentProtocol: "companion",
    });
    expect(device.getCredentials()).toBeUndefined();
    await peer.until(() => peer.closed.length === 1);
    expect(peer.sessions[0].authenticated).toBe(false);
  });

  it("moves one step per tap and separates held presses from released keys", async () => {
    const client = await remote();
    await client.command("right");
    expect(peer.state).toMatchObject({ cursor: 1, row: 2 });
    expect(peer.sessions[0].held.size).toBe(0);
    await client.command("right");
    expect(peer.state).toMatchObject({ cursor: 2, row: 2 });
    await client.command("left");
    expect(peer.state).toMatchObject({ cursor: 1, row: 2 });
    await client.command("down");
    expect(peer.state).toMatchObject({ cursor: 1, row: 3 });
    await client.command("up");
    expect(peer.state).toMatchObject({ cursor: 1, row: 2 });
    await client.keyDown("right");
    expect(peer.state.cursor).toBe(2);
    expect([...peer.sessions[0].held]).toEqual([4]);
    // An unrelated request is a deterministic barrier while the button is held.
    await client.getText();
    expect(peer.state.cursor).toBe(2);
    await client.keyUp("right");
    expect(peer.state.cursor).toBe(2);
    expect(peer.sessions[0].held.size).toBe(0);
    await client.command("right");
    expect(peer.state.cursor).toBe(3);
    await client.command("enter");
    expect(peer.state.screen).toBe("photos");
    await client.command("back");
    expect(peer.state.screen).toBe("home");
    await client.command("select");
    await client.command("home");
    expect(peer.state).toMatchObject({ screen: "home", activations: 2 });
    await expect(client.keyDown("next")).rejects.toThrow("does not support HID");
  });

  it("changes playback, seeks signed ten-second steps, advances and restarts media", async () => {
    const client = await remote();
    await client.command("play");
    expect(peer.state.playing).toBe(true);
    await client.command("play");
    expect(peer.state.playing).toBe(true);
    await client.command("pause");
    expect(peer.state.playing).toBe(false);
    await client.command("play_pause");
    expect(peer.state.playing).toBe(true);
    await client.command("playpause");
    expect(peer.state.playing).toBe(false);
    await client.command("skipforward");
    await client.command("skipforward");
    expect(peer.state.position).toBe(20);
    await client.command("skipbackward");
    expect(peer.state.position).toBe(10);
    await client.command("next");
    expect(peer.state).toMatchObject({ track: 1, position: 0 });
    await client.command("skipforward");
    await client.command("previous");
    expect(peer.state).toMatchObject({ track: 1, position: 0 });
    await client.command("volumeup");
    await client.command("volumeup");
    expect(peer.state.volume).toBe(22);
    await client.command("volumedown");
    expect(peer.state.volume).toBe(21);
    // Only power-off was confirmed. This deliberately makes no wake claim.
    await client.command("power");
    expect(peer.state.power).toBe(false);
  });

  it("replaces rather than appends text, preserving Unicode, clear and focus readback", async () => {
    const client = await remote();
    expect(await client.getText()).toBe("initial text");
    expect(await client.keyboardFocusState()).toBe("focused");
    await client.text("hello");
    expect(await client.getText()).toBe("hello");
    expect(peer.state.text).toBe("hello");
    await client.text("café日本語😀");
    expect(await client.getText()).toBe("café日本語😀");
    expect(peer.state.text).toBe("café日本語😀");
    await client.text("");
    expect(await client.getText()).toBe("");
    expect(peer.state.text).toBe("");
    peer.state.focused = false;
    expect(await client.keyboardFocusState()).toBe("unfocused");
    expect(await client.getText()).toBeUndefined();
    await client.text("must not insert without focus");
    peer.state.focused = true;
    expect(await client.getText()).toBe("");
  });

  it("rejects all in-flight requests on connection loss and opens a clean authenticated session", async () => {
    const client = await remote();
    peer.blocked.add("_hidC");
    peer.blocked.add("_mcc");
    const pending = Promise.all([
      expect(client.command("right")).rejects.toThrow("closed"),
      expect(client.command("play")).rejects.toThrow("closed"),
    ]);
    await peer.until(() => peer.sessions[0].pending.length === 2);
    peer.sessions[0].socket.destroy();
    await pending;
    expect(await client.isConnected()).toBe(false);
    await expect(client.command("home")).rejects.toThrow("not connected");
    await client.close();
    peer.blocked.clear();
    await client.connect();
    await client.command("right");
    expect(peer.state.cursor).toBe(1);
    expect(peer.sessions).toHaveLength(2);
    expect(peer.sessions[1].authenticated).toBe(true);
    expect(peer.sessions[1].received).toBeGreaterThan(8n);
    await client.close();
    expect(await client.isConnected()).toBe(false);
    await peer.until(() => peer.closed.length === 2);
  });

  it("explicit close rejects concurrent requests without leaving an active TCP session", async () => {
    const client = await remote();
    peer.blocked.add("_mcc");
    const pending = Promise.all([
      expect(client.command("play")).rejects.toThrow("closed"),
      expect(client.command("pause")).rejects.toThrow("closed"),
    ]);
    await peer.until(() => peer.sessions[0].pending.length === 2);
    await client.close();
    await pending;
    await peer.until(() => peer.closed.length === 1);
    expect(await client.isConnected()).toBe(false);
    await expect(client.command("play")).rejects.toThrow("not connected");
  });
});
