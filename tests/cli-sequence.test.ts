import { afterEach, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  lines: ["/connect 1", "/sequence down,right,left,up 2000", "/exit"],
  events: [] as Array<{ key: string; action: "down" | "up"; at: number }>,
  closedAt: undefined as number | undefined,
}));
vi.mock("node:readline/promises", () => ({
  default: {
    createInterface: () => {
      const closeListeners: Array<() => void> = [];
      return {
        on: (event: string, listener: () => void) => {
          if (event === "close") closeListeners.push(listener);
        },
        prompt: () => {},
        close: () => {
          for (const listener of closeListeners) listener();
        },
        async *[Symbol.asyncIterator]() {
          for (const line of session.lines) yield line;
        },
      };
    },
  },
}));
vi.mock("../src/cli/state.js", () => ({
  loadState: async () => ({ devices: [{ id: 1, host: "192.0.2.1", name: "Synthetic TV" }] }),
  saveState: async () => {},
}));
vi.mock("../src/bridge/NativeAppleTvBridge.js", () => ({
  NativeAppleTvBridge: class {
    async connect() {
      return {
        sendKeyDown: async (key: string) => {
          session.events.push({ key, action: "down", at: Date.now() });
        },
        sendKeyUp: async (key: string) => {
          session.events.push({ key, action: "up", at: Date.now() });
        },
        disconnect: async () => {
          session.closedAt = Date.now();
        },
      };
    }
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("releases each sequence key before waiting between discrete taps", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  // The CLI starts on import, so install the clock and mocked terminal before loading it.
  await import("../src/cli/repl.js");
  await vi.runAllTimersAsync();
  expect(errors).not.toHaveBeenCalled();
  expect(session.events.map(({ key, action }) => [key, action])).toEqual([
    ["down", "down"],
    ["down", "up"],
    ["right", "down"],
    ["right", "up"],
    ["left", "down"],
    ["left", "up"],
    ["up", "down"],
    ["up", "up"],
  ]);
  for (let index = 0; index < session.events.length; index += 2) {
    const down = session.events[index];
    const up = session.events[index + 1];
    expect(up.at - down.at).toBeGreaterThan(0);
    expect(up.at - down.at).toBeLessThan(100);
    const next = session.events[index + 2];
    if (next) expect(next.at - up.at).toBe(2000);
  }
  expect(session.closedAt).toBe(session.events.at(-1)!.at);
});
