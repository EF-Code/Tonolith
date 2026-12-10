# Tonolith v2 two-core carry evidence

The checked-in carry ran on a private TON validator. Both cores activated at
addresses derived before the peer tables were constructed. The low core sent
the low nibble and its carry, `[0, 1]`. The high core emitted `1` and both cores
halted. The evidence package is independent of the v1 demo.

## Replay

```sh
npm ci
npm run build
node dist/tools/verify-v2-carry.js benchmarks/v2/carry-local-validator.json
```

The [evidence file](../../benchmarks/v2/carry-local-validator.json) carries the
assembly sources, bootstrap and runtime code cells, initializer address, run
salt, and the raw activation, account, and transaction cells. The verifier
rebuilds the two addresses and immutable commitments, replays both state chains
from activation to halt, and compares exact message hashes across the two
accounts. It reports three delivered input messages and three acknowledged
inputs, including the duplicate pair. It reads fees from each core's transaction
cells. The initiating wallet's fees are outside the core fee totals.

The captured code matches the Acton build. The bootstrap code hash is
`ce5e6477e2ed570fec24df2877aacbfcdf5a75b0928a0e75ebc2bcaa1b076eaf`
and the runtime code hash is
`765abd3ff194512d0fe7e31bad1def1227f1f36417c6c7e4a878780f46093324`.

| Measurement | Low core | High core |
| --- | --- | --- |
| Address | `0:5ec49c0631b0597df97af8ec36801c0634c54dc92a9f80dd6de75f677a630f0b` | `0:1811e19eade38f9698855dc3fc7b29b709ce8be0e044f6b60faffa18e3d62a35` |
| Instructions executed | 10 | 7 |
| Total transaction fees, nanotons | 42,563,398 | 26,972,694 |
| Final core state hash | `e2893e80eb99bdd0b685ccebc17cc711ba1cc18f2225ea80bbc642cbfa1b1b31` | `9aeb491a9807946d882816d12c095509a4bf83f7898f850bc3d68bda48037f02` |

Run ID `47c9a041acd2df919387e5b4e77097091738851b47d38cd0fa0b0b1d8bd7a510`.
The original receipt is `2396b45844ca84acd35dba77bb946d782be5d12da9c5eb1fe03762ea784c3fc1`.
The duplicate receipt is `81e97b4bbd206c0ed0a1e69acac481ea70da13650ceb14efcced1dc77d8e9df2`.
Its before and after core state hash is
`1ad143f269bc336104fa3dac354f27c5516f65f0d2655376aa23d9a30d91312e`.
The duplicate charged 1,770,333 nanotons and emitted an acknowledgement with the
same destination state hash and no second input-commit event.

To reproduce on a clean private validator, use the setup in
[the native validator record](LOCAL_VALIDATOR.md) and run the carry mode with
the built Acton contracts and TypeScript tools.

```sh
acton build
npm run build
node scripts/verify-local-validator.mjs --carry --ton-dir <release-directory> --work-dir <validator-work-directory>
```

`--carry-evidence-only` captures and replays completed histories without sending
messages. Both modes report the path to their `carry-evidence.json` file.

## Public testnet boundary

The local record has one validator source. Public v2 receipts, fees, and
finality remain pending while the [local release gates](LOCAL_RELEASE.md) are
open. The same replay command takes public captures with `network` set to
`testnet` and two independent captures per core. It additionally corroborates
receipt identities and fees across TONCenter and TonAPI, checks both providers'
masterchain block hashes, and follows the masterchain's shard reference to the
receipt block. The public check relies on those providers for chain inclusion
and finality, with validator signatures outside its verification model.
