# Tonolith experiments

## Escrow policy comparison

Two direct Tolk contracts and one fixed Tonolith policy contract settled the
same signed claims in Acton. Each escrow was funded with 1 TON in the emulator
and paid a 0.5 TON principal. The strict policy allows primary completion before
takeover, backup completion during the backup window, and a customer refund at
or after the refund deadline. The reviewed policy also allows primary completion
during the backup window with an auditor's countersignature.

The fixed settlement code authenticates the claimant and any auditor against
the exact terms-cell hash, enforces the hard deadline limits, and pays the
recipient fixed in the terms once. The policy VM receives the requested role,
current window, and verified audit flag in registers. It executes at most 16
instructions, admits a verdict only after a halt with exactly one `OUT`, and
can approve or veto the requested payout. The two policies use different ROM
cells and the same settlement code hash. Each new job still has its own
StateInit and pins its ROM at deployment.

The independent TypeScript replay verifies the claim signatures and reconstructs
the verdict with Tonolith's emulator. The comparison reads the raw Acton
transaction and account cells to verify the StateInit, predecessor links, exact
destination and amount, and the settlement event. It joins the payout message to
the recipient transaction by message hash. All 11 cases matched in all four
configurations. Each successful case was submitted a second time, and all 14
duplicates preserved settlement data and emitted no second payout.

| Successful claim | Policy | Direct gas | Tonolith gas | Direct fees, nanotons | Tonolith fees, nanotons |
| --- | --- | ---: | ---: | ---: | ---: |
| Primary before takeover | Strict | 8,188 | 68,463 | 680,357 | 4,698,690 |
| Backup at takeover | Strict | 8,426 | 68,701 | 696,223 | 4,714,557 |
| Refund at deadline | Strict | 8,426 | 68,701 | 696,223 | 4,714,557 |
| Audited primary during backup | Reviewed | 8,954 | 69,565 | 731,430 | 4,772,157 |

Every accepted settlement took two transactions, one to decide and one to credit
the recipient. Gas measures the decision transaction. Fees sum the two receipt
totals. The report lists funding and duplicate fees separately. Each direct code
cell tree serialized to 394 or 404 bytes as a BOC. The fixed Tonolith code
serialized to 3,681 bytes and each policy ROM to 177 bytes.

The policy swap demonstrates reuse of one settlement contract code. For this
small rule change, it cost 6.5–6.9 times the direct settlement fees without
reducing transaction count. A direct Tolk contract could also express this
single difference as a configuration flag. The experiment uses the Tonolith instruction
executor inside one settlement transaction and measures that design in Acton
emulation. A design that dispatches decisions from a separate production v2
core would require its own transaction and fee measurements. The published
fixtures use deterministic test keys. [Full escrow results](escrow/results.json)

## Carry delivery schedules

The schedule replay begins with the verified private-validator carry and takes
the two delivery payloads and the duplicate from its raw receipts. It replays
the receipt order, puts the carry ahead of the low nibble, and tries an early
advance while the low nibble is still missing. All three replays halt with the
same program state and output `1`. Each duplicate preserves the state hash at
receipt. The early advance waits, and a delivery from the closed epoch returns
`INVALID_EPOCH`.

Changing delivery order changes the input commitment and final state hash.
The extra waiting advance preserves the reordered input commitment and changes
the final state hash again. The receipt-order replay reproduces the private
validator's recorded final state hash. The alternative schedules are emulator
experiments. Public testnet carry remains gated by the release record.
[Private-validator carry](../docs/v2/CARRY_EVIDENCE.md) · [Release gates](../docs/v2/LOCAL_RELEASE.md)

## Reproduce

From the repository root with Acton and Node.js installed, build the TypeScript
tools, then run both experiments.

```sh
npm ci
acton init --stdlib-only
npm run build
node experiments/escrow/experiment.mjs > escrow-results.json
node experiments/carry-schedules.mjs > carry-schedules.json
```

The escrow runner compiles the isolated Acton project, generates the same
public test signatures, runs the settlement cases, and verifies the raw traces
before writing the report. Raw traces and the generated fixtures are in
`experiments/escrow/build/`. Standard release tests use the root Acton manifest.
