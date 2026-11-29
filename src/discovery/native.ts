import dgram from "node:dgram";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";

const Services = ["_companion-link._tcp.local", "_airplay._tcp.local"];
const MulticastAddress = "224.0.0.251";
const MaxRecords = 4096;

export type NativeDevice = {
  name: string;
  address: string;
  port: number;
  airplayPort: number;
  identifier: string;
  model: string;
  properties: Record<string, string>;
  addresses: string[];
};

export type NativeDiscoveryTransport = {
  mdnsAddress?: string;
  mdnsPort?: number;
  networkInterfaces?: string[];
};

type DnsRecord = {
  name: string;
  type: number;
  ttl: number;
  value: string | Record<string, string> | { target: string; port: number };
};

/** Decode compressed DNS names with explicit cycle and packet bounds. */
function readName(packet: Buffer, start: number): { name: string; end: number } {
  const labels: string[] = [];
  const visited = new Set<number>();
  let offset = start;
  let end: number | undefined;
  let bytes = 0;
  while (true) {
    if (offset >= packet.length || visited.has(offset)) throw new Error("invalid DNS name");
    visited.add(offset);
    const length = packet[offset++];
    if ((length & 0xc0) === 0xc0) {
      if (offset >= packet.length) throw new Error("truncated DNS pointer");
      end ??= offset + 1;
      offset = ((length & 0x3f) << 8) | packet[offset];
      continue;
    }
    if (length & 0xc0) throw new Error("invalid DNS label");
    if (length === 0) return { name: labels.join("."), end: end ?? offset };
    bytes += length + 1;
    if (bytes > 254 || offset + length > packet.length) throw new Error("invalid DNS name length");
    labels.push(
      packet
        .toString("utf8", offset, offset + length)
        .replace(/\\/g, "\\\\")
        .replace(/\./g, "\\."),
    );
    offset += length;
  }
}

/** Includes answer, authority and additional records, independent of record order. */
export function parseDnsRecords(packet: Buffer): DnsRecord[] {
  if (packet.length < 12 || !(packet.readUInt16BE(2) & 0x8000)) return [];
  let offset = 12;
  const questions = packet.readUInt16BE(4);
  const count = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
  if (questions + count > MaxRecords) throw new Error("too many DNS records");
  for (let i = 0; i < questions; i++) {
    offset = readName(packet, offset).end + 4;
    if (offset > packet.length) throw new Error("truncated DNS question");
  }
  const records: DnsRecord[] = [];
  for (let i = 0; i < count; i++) {
    const owner = readName(packet, offset);
    offset = owner.end;
    if (offset + 10 > packet.length) throw new Error("truncated DNS record");
    const type = packet.readUInt16BE(offset);
    const recordClass = packet.readUInt16BE(offset + 2) & 0x7fff;
    const ttl = packet.readUInt32BE(offset + 4);
    const length = packet.readUInt16BE(offset + 8);
    offset += 10;
    const end = offset + length;
    if (end > packet.length) throw new Error("truncated DNS data");
    let value: DnsRecord["value"] | undefined;
    if (recordClass === 1) {
      if (type === 1 && length === 4) value = [...packet.subarray(offset, end)].join(".");
      if (type === 28 && length === 16) {
        value = Array.from({ length: 8 }, (_, index) =>
          packet.readUInt16BE(offset + index * 2).toString(16),
        ).join(":");
      }
      if (type === 12 || type === 33) {
        const nameOffset = offset + (type === 33 ? 6 : 0);
        if (nameOffset >= end) throw new Error("truncated DNS service");
        const target = readName(packet, nameOffset);
        if (target.end > end) throw new Error("invalid DNS service length");
        value =
          type === 12
            ? target.name
            : { target: target.name, port: packet.readUInt16BE(offset + 4) };
      }
      if (type === 16) {
        const properties: Record<string, string> = Object.create(null);
        let position = offset;
        while (position < end) {
          const size = packet[position++];
          if (position + size > end) throw new Error("truncated DNS TXT entry");
          const text = packet.toString("utf8", position, position + size);
          position += size;
          const separator = text.indexOf("=");
          if (separator > 0)
            properties[text.slice(0, separator).toLowerCase()] = text.slice(separator + 1);
          else if (text) properties[text.toLowerCase()] = "";
        }
        value = properties;
      }
    }
    if (value !== undefined) records.push({ name: owner.name, type, ttl, value });
    offset = end;
  }
  return records;
}

function nameLabels(name: string): string[] {
  const labels = [""];
  let escaped = false;
  for (const character of name) {
    if (escaped) {
      labels[labels.length - 1] += character;
      escaped = false;
    } else if (character === "\\") escaped = true;
    else if (character === ".") labels.push("");
    else labels[labels.length - 1] += character;
  }
  if (escaped) throw new Error("invalid DNS escape");
  return labels;
}

function question(name: string, type: number): Buffer {
  const labels = nameLabels(name);
  const parts = labels.map((label) => {
    const bytes = Buffer.from(label);
    if (!bytes.length || bytes.length > 63) throw new Error("invalid DNS query label");
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(5);
  tail.writeUInt16BE(type, 1);
  // Request a unicast reply, so discovery does not compete for multicast response delivery.
  tail.writeUInt16BE(0x8001, 3);
  return Buffer.concat([header, ...parts, tail]);
}

export async function discoverDevices(
  timeoutMs = 5000,
  transport: NativeDiscoveryTransport = {},
): Promise<NativeDevice[]> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
    throw new Error("invalid discovery timeout");
  if (timeoutMs === 0) return [];
  const records = new Map<string, { record: DnsRecord; expiresAt: number }>();
  const sockets: dgram.Socket[] = [];
  const interfaces = [
    ...new Set(
      transport.networkInterfaces ??
        Object.values(networkInterfaces()).flatMap(
          (entries) =>
            entries
              ?.filter((entry) => entry.family === "IPv4" && !entry.internal)
              .map((entry) => entry.address) ?? [],
        ),
    ),
  ];
  const closeSocket = (socket: dgram.Socket): void => {
    try {
      socket.close();
    } catch {
      /* Socket may not have bound. */
    }
  };
  const transmit = (socket: dgram.Socket, packet: Buffer): void => {
    try {
      socket.send(
        packet,
        transport.mdnsPort ?? 5353,
        transport.mdnsAddress ?? MulticastAddress,
        () => {},
      );
    } catch {
      closeSocket(socket);
    }
  };
  await new Promise<void>((resolve) => {
    let finished = false;
    const queries = new Set<string>();
    const send = (name: string, type: number): void => {
      const key = `${name.toLowerCase()}:${type}`;
      if (queries.has(key) || queries.size >= 512 || finished) return;
      queries.add(key);
      let packet: Buffer;
      try {
        packet = question(name, type);
      } catch {
        return;
      }
      for (const socket of sockets) transmit(socket, packet);
    };
    const receive = (packet: Buffer): void => {
      if (finished) return;
      try {
        for (const record of parseDnsRecords(packet)) {
          const key = `${record.name.toLowerCase()}:${record.type}:${typeof record.value === "string" ? record.value : ""}`;
          if (!record.ttl) records.delete(key);
          else if (records.size < MaxRecords || records.has(key))
            records.set(key, {
              record,
              expiresAt: performance.now() + record.ttl * 1000,
            });
          if (
            record.type === 12 &&
            typeof record.value === "string" &&
            Services.some((service) =>
              record.value.toString().toLowerCase().endsWith(`.${service}`),
            )
          ) {
            send(record.value, 33);
            send(record.value, 16);
          }
          if (record.type === 33 && typeof record.value === "object" && "target" in record.value) {
            send(record.value.target, 1);
            send(record.value.target, 28);
            send(record.name, 16);
            const service = Services.find((name) => record.name.toLowerCase().endsWith(`.${name}`));
            if (service)
              send(`${record.name.slice(0, -service.length - 1)}._device-info._tcp.local`, 16);
          }
        }
      } catch {
        // Malformed or unrelated multicast traffic must not abort discovery.
      }
    };
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(retry);
      for (const socket of sockets) closeSocket(socket);
      resolve();
    };
    const retry = setTimeout(() => {
      queries.clear();
      for (const service of Services) send(service, 12);
    }, timeoutMs / 2);
    setTimeout(finish, timeoutMs);
    for (const address of interfaces.length ? interfaces : [undefined]) {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      socket.on("error", () => closeSocket(socket));
      socket.on("message", receive);
      socket.once("listening", () => {
        if (finished) return;
        try {
          if (!transport.mdnsAddress || transport.mdnsAddress === MulticastAddress) {
            if (address) socket.setMulticastInterface(address);
            socket.setMulticastTTL(255);
          }
          for (const service of Services) transmit(socket, question(service, 12));
        } catch {
          closeSocket(socket);
        }
      });
      sockets.push(socket);
      try {
        socket.bind({ port: 0, address });
      } catch {
        closeSocket(socket);
      }
    }
  });
  return devicesFromRecords(
    [...records.values()]
      .filter(({ expiresAt }) => expiresAt > performance.now())
      .map(({ record }) => record),
  );
}

function isService(value: DnsRecord["value"]): value is { target: string; port: number } {
  return (
    typeof value === "object" && typeof value.target === "string" && typeof value.port === "number"
  );
}

function isProperties(value: DnsRecord["value"]): value is Record<string, string> {
  return (
    typeof value === "object" && Object.values(value).every((entry) => typeof entry === "string")
  );
}

function devicesFromRecords(records: DnsRecord[]): NativeDevice[] {
  const services = records.flatMap((record) =>
    record.type === 33 && isService(record.value)
      ? [{ name: record.name, value: record.value }]
      : [],
  );
  const properties = (name: string): Record<string, string> => {
    const txt = records.find(
      (record) => record.type === 16 && record.name.toLowerCase() === name.toLowerCase(),
    );
    return txt && isProperties(txt.value) ? txt.value : {};
  };
  const result: NativeDevice[] = [];
  for (const companion of services) {
    if (!companion.name.toLowerCase().endsWith(`.${Services[0]}`)) continue;
    const srv = companion.value;
    const name = companion.name.slice(0, -Services[0].length - 1);
    const airplay = services.find(
      (record) =>
        record.name.toLowerCase().endsWith(`.${Services[1]}`) &&
        (record.value.target.toLowerCase() === srv.target.toLowerCase() ||
          record.name.slice(0, -Services[1].length - 1).toLowerCase() === name.toLowerCase()),
    );
    const props = { ...properties(companion.name), ...(airplay ? properties(airplay.name) : {}) };
    const model =
      properties(`${name}._device-info._tcp.local`).model ?? props.model ?? props.rpmd ?? "";
    if (!/^(?:AppleTV|J\d)/i.test(model)) continue;
    const addresses = [
      ...new Set(
        records.flatMap((record) =>
          (record.type === 1 || record.type === 28) &&
          record.name.toLowerCase() === srv.target.toLowerCase() &&
          typeof record.value === "string"
            ? [record.value]
            : [],
        ),
      ),
    ];
    // Link-local IPv6 requires a scope identifier, which A/AAAA records do not carry.
    const address =
      addresses.find((value) => isIP(value) === 4) ??
      addresses.find((value) => !/^fe80:/i.test(value));
    if (!address || !srv.port) continue;
    const displayName = nameLabels(name).join(".");
    result.push({
      name: displayName,
      address,
      port: srv.port,
      airplayPort: airplay ? airplay.value.port : 7000,
      identifier: props.rpmrtid ?? props.deviceid ?? props.macaddress ?? displayName,
      model,
      properties: props,
      addresses,
    });
  }
  return result;
}

function normalizedAddress(address: string): string {
  if (isIP(address) !== 6) return address;
  // URL canonicalization compresses equivalent IPv6 spellings.
  try {
    return new URL(`http://[${address}]/`).hostname;
  } catch {
    return address.toLowerCase();
  }
}

type DeviceTarget = {
  host: string;
  identifier?: string;
  name?: string;
};

export async function resolveDevice(
  options: DeviceTarget,
  transport?: NativeDiscoveryTransport,
): Promise<NativeDevice> {
  return resolveDiscoveredDevice(await discoverDevices(3000, transport), options);
}

export function resolveDiscoveredDevice(
  devices: NativeDevice[],
  options: DeviceTarget,
): NativeDevice {
  const requestedAddress = normalizedAddress(options.host);
  // Saved identifiers survive DHCP changes; stale addresses and shared names
  // must never select a different receiver before an exact identifier match.
  let found: NativeDevice | undefined;
  for (const device of devices) {
    const matches = options.identifier
      ? device.identifier === options.identifier
      : device.addresses.some((address) => normalizedAddress(address) === requestedAddress) ||
        normalizedAddress(device.address) === requestedAddress;
    if (!matches) continue;
    if (found)
      throw new Error("Apple TV target is ambiguous; scan again before pairing or connecting");
    found = device;
  }
  if (!found)
    throw new Error("Apple TV target was not discovered; scan again before pairing or connecting");
  return found;
}
