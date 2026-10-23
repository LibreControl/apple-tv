import { Agent, request, type ClientRequest } from "node:http";
import { startPairing, type PairingSession } from "./auth.js";

/** A session owns one keep-alive connection so all pairing messages reach the same peer state. */
export async function createAirplayPairing(
  host: string,
  port: number,
  name: string,
): Promise<PairingSession> {
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  const pending = new Set<ClientRequest>();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const req of pending) req.destroy(new Error("AirPlay pairing session closed"));
    agent.destroy();
  };
  const post = (path: string, body: Buffer = Buffer.alloc(0)): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error("AirPlay pairing session closed"));
        return;
      }
      const req = request(
        {
          hostname: host,
          port,
          path,
          method: "POST",
          agent,
          headers: {
            "User-Agent": "AirPlay/320.20",
            Connection: "keep-alive",
            "X-Apple-HKP": "3",
            "Content-Type": "application/octet-stream",
            "Content-Length": body.length,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let length = 0;
          res.on("data", (chunk: Buffer) => {
            length += chunk.length;
            if (length > 1024 * 1024) {
              req.destroy(new Error("AirPlay pairing response too large"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("aborted", () => reject(new Error("AirPlay pairing response aborted")));
          res.on("end", () => {
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`AirPlay pairing HTTP status ${res.statusCode ?? "unknown"}`));
            } else resolve(Buffer.concat(chunks, length));
          });
        },
      );
      pending.add(req);
      const deadline = setTimeout(
        () => req.destroy(new Error("AirPlay pairing request timed out")),
        10_000,
      );
      deadline.unref();
      req.on("close", () => {
        clearTimeout(deadline);
        pending.delete(req);
      });
      req.on("error", reject);
      req.end(body);
    });
  try {
    await post("/pair-pin-start");
    return await startPairing((payload) => post("/pair-setup", payload), close, "airplay", name);
  } catch (error) {
    await close();
    throw error;
  }
}
