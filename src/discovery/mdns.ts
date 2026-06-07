import { AtvJsBridge } from "../bridge/AtvJsBridge.js";
import type {
  AppleTvBridge,
  AppleTvDiscoveryResult,
  DiscoverAppleTvOptions,
} from "../bridge/types.js";

export type { AppleTvDiscoveryResult, DiscoverAppleTvOptions } from "../bridge/types.js";

export async function discoverAppleTv(
  options: DiscoverAppleTvOptions = {},
  bridge: AppleTvBridge = new AtvJsBridge(),
): Promise<AppleTvDiscoveryResult[]> {
  return await bridge.discover(options);
}
