# @librecontrol/apple-tv

Native Apple TV adapter for the LibreControl universal device control stack.

Package identity:

- npm package: `@librecontrol/apple-tv`
- GitHub: `https://github.com/LibreControl/apple-tv`

## Direction

This package mirrors the `google-tv` repo shape so the LibreControl device adapters stay consistent:

```text
@librecontrol/core
@librecontrol/google-tv
@librecontrol/apple-tv
@librecontrol/lg-webos
@librecontrol/samsung-tv
@librecontrol/cli
@librecontrol/remote
```

The package owns its protocol implementation and requires Node.js 20.19.0 or newer.
`NativeAppleTvBridge` implements mDNS discovery, AirPlay and Companion pairing, authenticated encrypted Companion sessions, remote keys, keyboard input, and voice-streaming commands.
ChaCha20-Poly1305 uses pinned `@noble/ciphers` 2.4.0 instead of depending on an OpenSSL cipher being available in the host runtime, including Electron.
Other cryptographic primitives and networking use Node built-ins; no Electron runtime dependency is required.
The adapter, clients, and CLI share the `AppleTvBridge` contract.

## Install For Local Development

```bash
nvm use
corepack enable
yarn install
yarn verify
```

## REPL CLI

Run the manual tester:

```bash
yarn cli
```

Inside the shell:

```text
apple-tv> /scan
apple-tv> /pair 1
apple-tv> /code 1234
apple-tv> /code 5678
apple-tv> /connect 1
apple-tv> /home
apple-tv> /text hello
apple-tv> /tap select
apple-tv> /sequence home,down,select 150
apple-tv> /status
apple-tv> /exit
```

The CLI stores discovered devices and pairing state under ignored `.librecontrol/apple-tv/`.
Pairing requires two PINs: enter the AirPlay PIN first, then the new Companion PIN shown on the TV.
The example PINs above are illustrative, not fixed codes.
Saved credentials retain the existing four-field hexadecimal format, so replacing the protocol engine does not itself require re-pairing.
Treat the state directory as secret material: it contains long-term pairing keys.
On POSIX systems, the CLI restricts the state directory to `0700` and state file to `0600`, including previously created state.

`/tap <key> [holdMs]` controls how long a key is held.
`/sequence <keys> <delayMs>` uses short taps and applies the delay between completed taps, not between key-down and key-up.

## API

```ts
import {
  AppleTvAdapter,
  PairingClient,
  RemoteClient,
  createAppleTv,
  createFakeAppleTvBridge,
} from "@librecontrol/apple-tv";
```

Adapter-style usage:

```ts
import { createAppleTv } from "@librecontrol/apple-tv";

const tv = createAppleTv({
  host: "192.168.1.42",
  identifier: "living-room",
});

const pairing = await tv.startPairing();
try {
  const airplay = await pairing.submitCode("1234"); // Read the first PIN from the TV.
  if (airplay.status !== "awaiting-next-pin") {
    throw new Error(airplay.message ?? "AirPlay pairing failed");
  }
  const companion = await pairing.submitCode("5678"); // Read the new PIN from the TV.
  if (!companion.paired) {
    throw new Error(companion.message ?? "Companion pairing failed");
  }
} finally {
  await pairing.close();
}

// Persist tv.getCredentials() securely to reconnect after restarting your process.

await tv.connect();
await tv.sendKey("home");
await tv.inputText("hello");
await tv.disconnect();
```

## Developer Docs

- [Discovery](docs/discovery.md)
- [LibreControl direction](docs/librecontrol-direction.md)

## Regression protection

Run `yarn verify` before committing protocol changes.
The suite is hermetic: it does not discover your LAN, read saved device credentials, or operate a real Apple TV.

The behavioral harness runs the public adapter and clients against a stateful loopback receiver using actual HTTP/TCP pairing, pair verification, encrypted Companion frames, codecs, and keyboard archives.
Only discovery is redirected to the receiver's ephemeral ports.
Assertions check receiver state transitions rather than merely checking that one mock forwards arguments to another.

Protected behavior includes:

- Fresh two-PIN pairing, bad-PIN rejection, saved credentials, and independent authenticated reconnects.
- Nonzero encryption counters, directional keys, key release, single-step navigation, selection, Back, and Home.
- Explicit and toggled playback, signed seeking, next/restart behavior, volume, and power-off.
- Text replacement rather than append, Unicode, clearing, keyboard focus, and exact readback.
- Concurrent request rejection on disconnect, explicit teardown, and a clean subsequent connection.
- CLI sequence tap duration versus inter-key spacing, and exclusion of long-term keys from status output.

CI runs tests, clean builds, compiled imports, and installed-tarball CLI smoke checks on Node 20 and 22.
Formatting, lint, types, and both runtime jobs must pass the final `Build` gate.
Build and prepack remove the old distribution first, preventing deleted bridges or vendor code from leaking into a release.

### Hardware gate

Passing the loopback suite is not hardware certification.
When changing protocol behavior, repeat the relevant checks under [Hardware verification](#hardware-verification), with a person observing the display.
Start navigation away from screen edges, use one short tap at a time, and distinguish intentional holds from pauses between taps.
Use a normal playing video rather than an ad for playback checks and a visibly focused test field for text checks.
Power tests require an attended display and must not run automatically in CI.

Siri recognition, mute, and reliable projector wake are not green capabilities.
Do not promote them to supported status based on acknowledgments or simulated receiver behavior.

### Publishing

The release workflow accepts only the exact current `main` commit from a successful same-repository push CI run, including its final `Build` gate.
Automatic npm publication stays disabled until npm trusted publishing is configured for `LibreControl/apple-tv` and workflow `release.yml`, and the repository variable `NPM_TRUSTED_PUBLISHING_ENABLED` is set to `true`.
The workflow uses GitHub's built-in token unless an optional `RELEASE_TOKEN` is configured.
Release notes and version/changelog changes are generated by semantic-release, not edited by hand.

## Scope

The native stack includes OPACK, TLV8, binary property lists and RTI keyboard archives, HAP SRP-6a pairing, Ed25519 signatures, X25519 pair verification, HKDF-SHA512, and ChaCha20-Poly1305 transport encryption.
Peer SRP proofs, signatures, and pairing identifiers are verified before session keys are accepted.
SRP modular exponentiation uses JavaScript BigInt and is variable-time; it is not a constant-time cryptographic implementation.

The control surface includes press/release, navigation, playback, power, volume, text replacement/readback, and keyboard focus through `RemoteClient`.
Assistant and PCM voice-streaming APIs are experimental: the tested voice-start/audio/stop path displayed Siri but did not produce speech recognition or launch an app.
Press/release is supported for HID keys; media commands such as next/previous are single-shot operations.
Mute is not implemented by the Companion control surface and fails explicitly, as it did with the previous protocol engine.
CLI `/status` describes the local client session, not live Apple TV playback or power state, and reports pairing presence without printing credential material.
Device support for each command, especially volume and voice, must be established on hardware.

Tests exercise wire codecs, cryptographic vectors, simulated authenticated peers, and transport failures.
Those checks do not establish physical-device pairing, visible button effects, text entry, or Siri recognition.
See [Discovery](docs/discovery.md) for network limitations, optional discovery transport overrides, and the explicit target-resolution contract.
Pairing and connection require discovery: an exact saved identifier takes precedence over a stale host; without an identifier, the address must uniquely match.
Shared display names never select a target, and missing or ambiguous targets fail instead of using fabricated devices or fallback ports.

## Hardware verification

Tested against a network Apple TV advertising model `J305AP`, with the user observing the projected display.
Native discovery resolved the advertised Companion port.
Fresh AirPlay and Companion PIN pairing completed, new credentials were saved without printing values, and two fresh connections authenticated with those credentials.
Home worked after pairing.

User-confirmed controls:

- Home returned from YouTube playback.
- Left/Right and bounded Up/Down taps moved the selection.
- Select opened Photos; Back closed it; held Home opened Control Center.
- Explicit Pause/Play and the Play/Pause toggle worked.
- Ten-second forward/backward seeking worked in YouTube.
- Next changed video; Previous restarted the current video.
- Volume Up/Down changed the connected audio volume.
- Text entry, replacement with `café 日本語 😀`, and device readback matched; clearing the field returned an empty readback.
- Keyboard focus was detected in YouTube Search and reported unfocused after Home.

Failures and limits:

- Mute is unsupported and fails explicitly.
- The assistant-only gesture showed no Siri interface even though the physical remote worked.
- The full voice path displayed Siri, but streamed “What time is it?” produced no observed answer and “Open YouTube” did not launch YouTube.
  Transport acknowledgments do not prove audio recognition.
- Power turned off the Apple TV/display setup.
  Reconnect and Home left the Apple TV box light on, but the projector did not reliably restore its picture; the user restarted the projector and selected HDMI 1 manually.
  Reliable projector wake is not established.

The first navigation sequence exposed a CLI bug: its delay was interpreted as a key-hold duration, causing movement to screen edges.
The corrected command separates short taps from inter-key delays and has a deterministic regression test.
