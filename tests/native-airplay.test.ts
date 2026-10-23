import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createAirplayPairing } from "../src/protocol/airplay.js";
import { decodeTlv, encodeTlv } from "../src/codec/tlv.js";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

describe("native AirPlay pairing HTTP", () => {
  it("keeps setup on one connection and closes it when the session ends", async () => {
    const paths: string[] = [];
    const sockets = new Set<unknown>();
    const server = createServer((request, response) => {
      paths.push(request.url!);
      sockets.add(request.socket);
      expect(request.headers["x-apple-hkp"]).toBe("3");
      expect(request.headers["content-type"]).toBe("application/octet-stream");
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        if (request.url === "/pair-pin-start") {
          response.end();
          return;
        }
        expect(decodeTlv(Buffer.concat(chunks)).get(6)).toEqual(Buffer.from([1]));
        response.end(encodeTlv({ 6: 2, 2: Buffer.alloc(16, 1), 3: Buffer.alloc(384, 2) }));
      });
    });
    const port = await listen(server);
    try {
      const session = await createAirplayPairing("127.0.0.1", port, "test");
      expect(paths).toEqual(["/pair-pin-start", "/pair-setup"]);
      expect(sockets.size).toBe(1);
      await session.close();
      await expect(session.finish("1234")).rejects.toThrow("no longer available");
    } finally {
      await close(server);
    }
  });

  it("rejects HTTP errors before interpreting their bodies as pairing data", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(403);
      response.end("denied");
    });
    const port = await listen(server);
    try {
      await expect(createAirplayPairing("127.0.0.1", port, "test")).rejects.toThrow(
        "HTTP status 403",
      );
    } finally {
      await close(server);
    }
  });

  it("rejects a truncated response without hanging", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Length": 100 });
      response.write("partial");
      response.flushHeaders();
      setImmediate(() => response.destroy());
    });
    const port = await listen(server);
    try {
      await expect(createAirplayPairing("127.0.0.1", port, "test")).rejects.toThrow();
    } finally {
      await close(server);
    }
  });
});
