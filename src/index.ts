export {
  AppleTvAdapter,
  AppleTvDevice,
  createAppleTv,
  type AppleTvDeviceConfig,
  type AppleTvPairingSession,
} from "./adapter/AppleTvAdapter.js";
export { PairingClient, type PairingClientOptions } from "./client/PairingClient.js";
export { RemoteClient, type RemoteClientOptions } from "./client/RemoteClient.js";
export {
  discoverAppleTv,
  type AppleTvDiscoveryResult,
  type DiscoverAppleTvOptions,
} from "./discovery/mdns.js";
export { AppleTvRemoteKeys, normalizeRemoteKeyName, type RemoteKeyName } from "./codec/remote.js";
export { NativeAppleTvBridge } from "./bridge/NativeAppleTvBridge.js";
export type { NativeDiscoveryTransport } from "./discovery/native.js";
export { FakeAppleTvBridge, createFakeAppleTvBridge } from "./testing/FakeAppleTvBridge.js";
export type {
  AppleTvBridge,
  AppleTvConnection,
  AppleTvCredentials,
  AppleTvKeyName,
  AppleTvPairingHandshake,
  AppleTvPairingResult,
} from "./bridge/types.js";
