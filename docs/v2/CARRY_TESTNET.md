# Tonolith v2 on TON testnet

On 22 December 2026, two contracts completed a carry from 06:36:06 to
06:37:48 UTC. The low core added 15 and 1. It sent the low nibble `0` on
port 0 and carry `1` on port 1. The high core consumed both inputs, emitted
`1` and halted. Both accounts reached HALT. The high program reports the
carry bit. It does not implement a general eight-bit adder.

| Testnet measurement | [Low core](https://testnet.tonviewer.com/kQAQNGYmAUvD8PkMvqRWfROoMnidDRHSe3yI-mJ6OxopPFV_) | [High core](https://testnet.tonviewer.com/kQCAVdjHxHsmoBH-RbsSxEWa9kZjdDQHN9d2mIzviY1pDSqE) |
| --- | --- | --- |
| Activation transaction by logical time | [117859629000003](https://testnet.tonviewer.com/transaction/c23950e3c3ca712e04048f8c6d92f0235b2461a493e51d01327329e419fc9211) | [117859629000004](https://testnet.tonviewer.com/transaction/1ed4aebff47f0629b09e4cee989d80456d9f335f8a0965f7b8a39b840aa9135a) |
| Last transaction by logical time | [117859845000008](https://testnet.tonviewer.com/transaction/7e6cc8d2aa0b7ca225dfe3155906183d39ccd57411aec385b22c7420ed405c25) | [117859884000006](https://testnet.tonviewer.com/transaction/e533ace4f70b180c6dc707daa43ac88ed5fc783db7b3fbbbb31600fb2039fb2b) |
| Finalized transactions | 17 | 11 |
| Instructions executed | 10 | 7 |
| Transaction fees in nanotons | 32,852,412 | 27,128,216 |
| Peak gas across all transactions | 50,098 | 54,726 |
| Peak action count | 4 | 4 |
| Maximum outbound message size per transaction in bits | 3,876 | 3,652 |
| Runtime data at activation and halt | 28 cells, 5,358 bits | 28 cells, 5,358 bits |
| Final state hash | `3bff42613b2d0a22e7fefc70dc53604a1516c849a52073d5a2a3f82a7a4cd07a` | `e59c5a3d73a15b51cea8da5152b093275ad96f27e582d40feb5c130125db2b28` |

The two cores incurred **0.059980628 testnet TON** in combined transaction
fees. This sums the raw `totalFees` fields once per receipt. It excludes the
initiating wallet's costs. The wallet attached 1.09 testnet TON across nine
wallet orders. Some value returned to the wallet and some remains in the two
contracts. Each `Advance` executed one instruction, including when several
messages traveled in the same wallet order.

## Duplicate delivery

The low core dispatched the first output twice in the same wallet order.
The [original receipt](https://testnet.tonviewer.com/transaction/70f7ebd8cbe3b17b531205d4975f6d8fe1e8874586036c2526beba32f0d1e5fb)
and [duplicate receipt](https://testnet.tonviewer.com/transaction/52343e399a33defc6ae9c01c179206632df0e117ea6f4817778ee2d9d62f64a2)
acknowledged the same output ID and destination state hash
`775136fbc0d8f5b54c15b069f9e5a25aea3e2197e0076719886d4abbd3b05078`.
The duplicate cost 1,770,333 nanotons. It emitted no new input commitment.
The [carry delivery](https://testnet.tonviewer.com/transaction/f887e917c4f928040c1d1a55f0814da506781a98f8300bbadacf60b903946ae0)
then committed the second distinct input. All three deliveries and all three
acknowledgements match across the accounts by exact message cell hash.

## Independent replay

The [public capture](../../benchmarks/v2/carry-testnet.json) includes the
assembly, compiled cells, run salt, initializer, account states and both raw
provider histories. The [finality record](../../benchmarks/v2/carry-testnet-finality.json)
lists every receipt's identity, fees and shard and masterchain references.

With Node.js 26 and the locked dependencies, replay the archived transaction
cells locally. The test checks the archived fee and transaction identifiers.
No wallet is required.

```sh
npm ci
node --import tsx --test tests/v2/testnet-carry.test.ts
```

For a fresh finality check, run the online verifier from the repository root.
It queries TONCenter and TonAPI, compares the receipt identities and fees,
checks TONCenter's finalized status, compares the masterchain block hashes
and follows the shard references to each transaction block.

```sh
npm run build
node dist/tools/verify-v2-carry.js benchmarks/v2/carry-testnet.json > verified.json
node -e 'require("node:assert/strict").deepEqual(require("./verified.json").finality, require("./benchmarks/v2/carry-testnet-finality.json"))'
```

The verified run ID is
`a0c0491fc153b120e0b2c7d5a1f5c2be0eef7cfc5232f763d4706c8cbbb8b714`.
The 28 receipts map to nine distinct masterchain blocks from 105888290 through
105888545. Finality relies on these two providers. The verifier does not
validate validator signatures. A provider outage can interrupt this live check.

The [private-validator run](CARRY_EVIDENCE.md) uses separate addresses and a
different run ID. The public contracts use the same compiled bootstrap and
runtime code as that run. The [v1 Fibonacci demo](../TESTNET.md) is independent.
