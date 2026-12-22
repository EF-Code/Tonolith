# Tonolith v2 testnet validation

The [public two-core carry](CARRY_TESTNET.md) completed on TON testnet.
Both cores halted and the verifier corroborated 28 finalized transactions
with TONCenter and TonAPI. The single-core Fibonacci procedure below remains
a separate test plan. [v1 public evidence](../TESTNET.md) is independent.

## Release boundary

The deployed carry uses the single-step build from the
[local release record](LOCAL_RELEASE.md). Repeat the local checks when
changing a candidate. All network commands here target testnet.

## Preflight

```sh
acton wallet list
acton doctor
acton fmt --check
acton check
acton build
acton test --fuzz-seed 42
npm run test:contract:coverage
npm run test:contract:release-coverage
npm run test:contract:mutation
acton test tests --exclude tests/tonolith.test.tolk --mutate --mutate-contract TonolithCoreV2 --mutation-levels critical,major --mutation-workers 3 --fuzz-seed 42
node scripts/check-v2-queue-mutants.mjs
acton test tests/v2_bootstrap.test.tolk --mutate --mutate-contract TonolithBootstrapV2 --mutation-levels critical,major --mutation-workers 2 --fuzz-seed 42
npm run typecheck
npm test
npm run test:coverage
```

The deployment wallet is selected by the script as
`tonolith-testnet`. A second independently funded keeper should be available
as `tonolith-keeper-b`. Wallet files, mnemonics, signed messages, provider
credentials, and API keys stay outside the repository and are never printed.

Use `acton wallet airdrop tonolith-testnet --net testnet` to request testnet
TON. In an environment with an outbound HTTP proxy, set `ACTON_USE_PROXY=1`
for Acton's faucet and RPC commands.

## Single-core Fibonacci deployment

For the separate Fibonacci experiment, use the testnet selector.

```sh
acton script scripts/deploy-v2-fibonacci.tolk --net testnet --explorer tonviewer
```

Capture the script output and explorer data without committing secrets. The
deployment record must contain:

```text
network: testnet
address: <raw address>
deployment transaction: <transaction link>
deployment lt / masterchain reference: <values>
code hash: <hash>
initial data hash: <hash>
StateInit hash: <hash>
program id: e140cb991c86e81663dbe688da3e6a2b18d14b260b0aca0a0c7b1381707a7dda
ROM root: 029ccf15774f680518705bb7c8be4b2ca92f34a4ceb9c963e55609225398c748
RAM root: ed807133df392920f6ed73d30ab7e67ecaee528d940e1be1ea8e44cd25031b8e
route root: 9e548d24c3c980ff9fe617f92286289613d6deae0b0da0cbe88aa8a51e6d9bcb
limits hash: f8d3ee4ee34e55e437aa1decfa2742d81aa6d623beec67c9394d736376beb1fb
static commitment: 2c5978dc7ca91a1899cd345f5e9232500f50670ac7612fddb30f64eb879677f9
initial state hash: <hash>
final state hash: <hash>
```

The immutable commitments above are the canonical Fibonacci artifact values;
the address and StateInit hashes still depend on the compiled contract code
and the complete network cell. Verify them from the actual StateInit BOC.

The script checks each observed batch event and resumes at the latest state of
the deterministic account after interruption. It prints `OUTPUT` lines from
`V2LegacyOutputCommitted` (`0x544E4CA5`), whose body contains the ABI version,
query ID, run ID, core ID, output index, instruction count, value, and output
commitment in that order. Record the deployment's initial state from its
StateInit when a resumed invocation begins at a later batch.

## Transaction and keeper checks

For the deployment and each accepted one-step `Advance`:

1. confirm RPC submission, inclusion, and masterchain-referenced finality as
   separate observations;
2. record gas used, computation/action/forward/storage fees, balance, and
   reserve behavior;
3. verify `advanceCount`, `instructionCount`, PC, output event, previous-state
   hash, next-state hash, and the next expected message;
4. submit one tick from `tonolith-keeper-b` rather than the deployer;
5. deliberately submit a stale count/hash from the other keeper and verify
   rejection with no architectural state change;
6. retry with the fresh count/hash and verify exactly one accepted mutation;
7. replay the accepted history with the independent verifier using two
   independent chain data sources;
8. export a trace accepted by the visualizer and label it `testnet`, never
   `local-emulator`.

The expected output sequence is `1, 1, 2, 3, 5, 8, 13`. A testnet claim is
incomplete unless the output events, final state hash, actual fees, and finality
are all recorded.

## Read-only keeper and verifier

Build the CLI with `npm run build`. The keeper can read an active account with
`node dist/tools/tonolith-v2.js keeper run keeper.json`. Use the address and
code hash from deployment, and the run ID and limits from the artifact.

```json
{
  "provider": "toncenter",
  "queryId": "1",
  "core": {
    "network": "testnet",
    "address": "<contract address>",
    "codeHash": "<64 hex digits>",
    "runId": "<64 hex digits>",
    "artifactMaxInstructions": 1,
    "artifactMaxOutputs": 16,
    "maxInstructions": 1,
    "maxOutputs": 16,
    "advanceValueNano": "10000000",
    "dispatchValueNano": "20000000"
  }
}
```

The keeper checks the deployed code and run ID before emitting a planned
message. The CLI runs without a signing wallet.

After a single-core run, derive the expected address and commitments from its
artifact and compiled contract and replay the live history.

```sh
node dist/tools/tonolith-v2.js verify-testnet <artifact-dir> --code build/TonolithCoreV2.json --trace testnet-trace.json
```

The verifier reads TONCenter and TonAPI independently. Each source anchors its
raw transaction history to the account head and recovers deployment StateInit
from the activating transaction. Replay checks each batch receipt and the
final account data. For Fibonacci, require final status `3` (HALT), 97
accepted advances, and the expected output commitment. Record shard inclusion
and its masterchain reference separately. Provider agreement alone does not
establish finality. The optional `--trace` writes a visualizer-compatible
file when replay verifies. Its frames carry the receipt hashes, and its
unresolved list records the outstanding finality check.

Measure resource use from the same verified history.

```sh
node dist/tools/tonolith-v2.js benchmark testnet <artifact-dir> --code build/TonolithCoreV2.json
```

The report includes gas, fees by transaction phase, action counts, and the
action phase's total outbound message size for every accepted advance. It
also counts unique data cells and bits at deployment and at the verified
account head. Compare those two samples for endpoint growth. The forwarding
and action fee fields come from the TON action phase and can overlap. Use
`totalFeesNano` for the total debited by the transaction.

Archive each provider's evidence after the keeper has stopped submitting.

```sh
node dist/tools/tonolith-v2.js capture-testnet <address> --provider toncenter > toncenter.json
node dist/tools/tonolith-v2.js capture-testnet <address> --provider tonapi > tonapi.json
```

The archive source IDs are `toncenter-testnet` and `tonapi-testnet`. Supply
those IDs and their files to the existing `verify-run` manifest for offline
replay. If the account changes between reads, capture both sources again at
the same stable account head. The capture supports active accounts with up to
10,000 ordinary transactions and requires a complete predecessor chain.
Optional credentials come from `TONCENTER_API_KEY` and `TONAPI_KEY`. Set
`NODE_USE_ENV_PROXY=1` when the Node.js CLI needs the environment's HTTP proxy.
Each history request can retry a rate limit twice and honors provider delays
of up to ten seconds.

## Two-core carry

`buildV2CarryDeployment` derives both bootstrap StateInit addresses from the
initializer, pinned runtime code hash, shared run ID, and individual core IDs.
It then builds the runtime data for each core with the final peer address. A
one-time internal activation from the initializer installs the pinned runtime
and the full immutable peer table at the existing address. The activation
receipt carries the bootstrap StateInit and the runtime code and data.

The [public replay](CARRY_TESTNET.md) requires no wallet. For a new run,
build with Acton 1.0.0 and Node.js 26. The sender uses an Acton v4r2 wallet
named `tonolith-testnet`. The planning command reads its public identity
and computes the two addresses without sending messages.

```sh
acton build
npm run build
node scripts/testnet-carry.mjs
```

The `--broadcast` option spends testnet TON. A fresh run requires at least
1.19 testnet TON in the wallet, including the script's margin for fees. The
default run salt identifies this experiment for the same initializer. Use
`--run-salt` with a fresh 64-digit lowercase hexadecimal value to derive a
different pair and pass the same salt to each command. The script checks
the compiled code and assembly against the private-validator fixture.

```sh
node scripts/testnet-carry.mjs --broadcast
node scripts/testnet-carry.mjs --capture
```

A second invocation with the same wallet and salt resumes only from a known
pair of state hashes. After an interrupted submission, wait for the outstanding
wallet order to settle before resuming. Capture reads both providers and
writes `build/carry-testnet.json` and `build/carry-testnet-finality.json`.
The [private-validator capture](CARRY_EVIDENCE.md) remains separate.

## Evidence ledger

| Evidence | Status | Record |
| --- | --- | --- |
| Two-core code, data and StateInit | Verified | [Public capture](../../benchmarks/v2/carry-testnet.json) |
| Deployment inclusion and finality | Verified for 28 receipts | [Finality record](../../benchmarks/v2/carry-testnet-finality.json) |
| Gas and fees | Verified for both cores | [Measurements](CARRY_TESTNET.md) |
| Duplicate delivery and acknowledgement | Verified | [Matched messages](CARRY_TESTNET.md#duplicate-delivery) |
| Two-core carry and independent replay | Verified | [Replay](CARRY_TESTNET.md#independent-replay) |
| Single-core v2 Fibonacci | Pending | Local and fork results only |
| Second keeper and stale request | Pending | Single wallet used for carry |
| Bounce, retry and backpressure recovery | Pending | Local tests only |
| Visualizer-compatible public trace | Pending | Raw receipts archived |
