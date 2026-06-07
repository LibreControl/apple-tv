# Discovery

`@librecontrol/apple-tv` discovers Apple TV devices through the configured bridge.

The default bridge uses the vendored implementation under `src/vendor/atvjs`, which handles Apple
TV mDNS scanning and returns usable device records for subsequent pairing and remote control.

## Current Shape

- exported discovery entrypoint: `discoverAppleTv()`
- default bridge: `AtvJsBridge`
- test bridge: `FakeAppleTvBridge`
- manual fallback: callers can still add a device directly by host/IP

## Why A Bridge

The `google-tv` package owns its transport and wire codecs directly. Apple TV support has more
moving pieces, including AirPlay pairing, Companion pairing, and remote key transport. Using a
bridge keeps the repo structure aligned with `google-tv` while letting us swap protocol engines
without changing the adapter or CLI surface.

## Developer Constraints

When changing discovery code:

- keep `discoverAppleTv()` independent from the CLI
- preserve the bridge interface so tests can stay in-memory
- keep direct-IP flows working even when mDNS is unavailable
- prefer adding normalization at the bridge boundary instead of leaking upstream shapes into the adapter layer
