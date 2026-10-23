import { NativeAppleTvBridge } from "../bridge/NativeAppleTvBridge.js";
import type {
  AppleTvBridge,
  AppleTvDiscoveryResult,
  DiscoverAppleTvOptions,
} from "../bridge/types.js";

export type { AppleTvDiscoveryResult, DiscoverAppleTvOptions } from "../bridge/types.js";

export async function discoverAppleTv(
  options: DiscoverAppleTvOptions = {},
  bridge: AppleTvBridge = new NativeAppleTvBridge(),
): Promise<AppleTvDiscoveryResult[]> {
  return await bridge.discover(options);
}
