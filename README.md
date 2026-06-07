# @librecontrol/apple-tv

Apple TV adapter scaffold for the LibreControl universal device control stack.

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

The Apple TV implementation uses a bridge-based protocol layer. The default bridge is backed by
the vendored in-repo implementation under `src/vendor/atvjs`, so this package stays self-contained
at the Apple TV protocol layer instead of depending on a separate adapter package.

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
apple-tv> /connect 1
apple-tv> /home
apple-tv> /text hello
apple-tv> /tap select
apple-tv> /sequence home,down,select 150
apple-tv> /status
apple-tv> /exit
```

The CLI stores discovered devices and pairing state under ignored `.librecontrol/apple-tv/`.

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
await pairing.submitCode("1234");
await pairing.close();

await tv.connect();
await tv.sendKey("home");
await tv.inputText("hello");
await tv.disconnect();
```

## Developer Docs

- [Discovery](docs/discovery.md)
- [LibreControl direction](docs/librecontrol-direction.md)

## Scope

This scaffold keeps the same adapter, client, CLI, testing, and docs layout as `google-tv`,
but swaps the low-level protocol stack for an Apple TV bridge. The public API is intentionally
small while the protocol implementation matures.

## Attribution

The vendored Apple TV implementation is derived from `bsharper/atvjs`, which documents itself as
a partial TypeScript port of `pyatv`. It is included directly in this repository so the Apple TV
adapter can ship as a single package.
