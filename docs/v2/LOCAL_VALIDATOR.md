# Tonolith v2 local validator

The validator smoke run deploys a three-instruction `LDI 7`, `OUT`, `HALT`
program to a private TON chain and compares each committed state hash against
the TypeScript emulator. It checks direct external rejection with exit code
`191`, a stale internal advance with exit code `120`, the output commitment,
and successful action processing at the minimum advance value. The optional
Fibonacci run applies the same checks to all 97 advances and seven outputs.

## Reproduce the run

Use the Linux TON `v2026.11` release archive for your architecture. The runner
uses the archive's `validator-engine`, `lite-client`, `create-state`,
`generate-random-id`, Fift libraries, and genesis template. On a machine that
cannot run AppImages through FUSE, extract each of those four executables with
`--appimage-extract` under `unpacked/<executable>` in the release directory.
[TON v2026.11 release](https://github.com/ton-blockchain/ton/releases/tag/v2026.11)

Build Tonolith and start the validator in its own terminal.

```sh
npm ci
acton init --stdlib-only
acton build
python3 scripts/start-local-validator.py --ton-dir /path/to/ton-release
```

Run the smoke check from a second terminal. Add `--fibonacci` to select the
larger program. Each program requires an unused deployment address on the
local chain. To repeat a program, start a fresh validator with a new
`--work-dir` and pass the same path to the verifier.

```sh
node scripts/verify-local-validator.mjs --ton-dir /path/to/ton-release
```

The starter binds to loopback and creates fresh genesis keys in
`build/local-validator`. The verifier reports JSON lines and saves transaction
dumps and signed local message BOCs in an ignored directory under that path.
The private chain uses global ID `-217`. The pinned testnet configuration cells
provide VM capabilities, storage prices, gas prices, and forwarding prices for
the local run. [Configuration cells](../../spec/v2/local-validator-config.json)
