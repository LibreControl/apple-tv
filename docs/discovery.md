# Discovery

`discoverAppleTv()` uses the native `NativeAppleTvBridge` by default.
The package owns DNS encoding, compressed-name parsing, mDNS queries, and service-record aggregation without runtime dependencies.

## Service resolution

Discovery queries `_companion-link._tcp.local` and `_airplay._tcp.local` over IPv4 mDNS on each non-loopback IPv4 interface.
Queries request unicast responses on ephemeral UDP sockets, so scanning does not require exclusive access to port 5353.
Responses may contain compressed DNS names and split PTR, SRV, TXT, A, and AAAA records across packets.
The scanner follows service instances and target hostnames, then merges Companion and AirPlay records by target hostname or instance name.
It also queries `_device-info._tcp.local` TXT records for the hardware model.

Only devices with a Companion service and an Apple TV model (`AppleTV…` or `J` followed by digits) are returned.
IPv4 addresses are preferred; global IPv6 addresses from response records can also be used.
Link-local IPv6 addresses are not selected because DNS AAAA records do not supply the required interface scope.
IPv6-only mDNS networks are not currently scanned.

The default discovery window is five seconds, with a repeated browse query halfway through.
Malformed packets are ignored, DNS compression cycles and out-of-bounds records are rejected, and query/record counts are bounded.
Sockets are closed when the deadline expires, including when an interface cannot send multicast traffic.

## Direct host use

Callers can still supply a host directly through the API or CLI `/add <host> [name]`.
Pairing and connection first attempt service discovery to resolve the advertised ports.
When no matching service is found, direct-host use falls back to Companion port 49152 and AirPlay port 7000.
These fallback ports are not guaranteed: devices advertising a different Companion port need working discovery.

## Bridge contract

The public discovery entrypoint and adapter do not depend on CLI state.
`AppleTvBridge` remains the boundary for discovery, pairing, and remote operations.
`FakeAppleTvBridge` remains available for isolated client tests; its results are not protocol or hardware validation.
