# Tonolith v2 local release record

This record covers local v2 validation. The testnet gate remains closed while
the raw contract branch threshold, full dependency mutation audit, and public
network checks remain open.

## Toolchain observed

- Acton `1.0.0`, git revision `3a4f0dc`;
- Tolk `1.4.0` through the Acton installation;
- Node.js `v26.14.0`;
- npm `11.21.3`;
- TypeScript cell dependencies from the checked-in lockfile;
- effective Git identity `EF-Code` /
  `111162892+EF-Code@users.noreply.github.com`.

## Commands and results

| Gate | Command | Result |
| --- | --- | --- |
| Acton formatting | `acton fmt --check` | PASS |
| Acton static checking | `acton check` | PASS |
| Acton compilation | `acton build` | PASS |
| Acton functional suite | `acton test --fuzz-seed 42` | PASS (56 tests) |
| TypeScript typecheck | `npm run typecheck` | PASS |
| TypeScript build | `npm run build` | PASS |
| TypeScript suite | `npm run test:coverage` | PASS (119 tests) |
| Clean-directory reproducibility | `tests/v2/reproducibility.test.ts` | PASS |
| Local Acton Fibonacci script | `acton script scripts/deploy-v2-fibonacci.tolk` | PASS (97 single-step advances, seven output events, final hash agrees with TypeScript) |
| Acton Fibonacci on a testnet fork | `acton script --fork-net testnet --fork-block-number 102645407 scripts/deploy-v2-fibonacci.tolk` | PASS (same 97 advances, seven outputs, and final state hash in fork emulation) |
| Native local validator | `node scripts/verify-local-validator.mjs --fibonacci --ton-dir <release-directory>` | PASS (97 replayed batch receipts, seven output events, stale rejection, phase measurements and balance reconciliation) |
| Acton gas snapshot | `acton test --snapshot benchmarks/gas-v2.json --fuzz-seed 42` | PASS (snapshot checked in) |
| Acton source-level union coverage | `npm run test:contract:coverage` | PASS for repository gate (99.87% lines, 76.04% raw branch edges, 89.09% blended) |
| TypeScript coverage | `npm run test:coverage` | PASS (99.07% lines, 91.34% branches, 99.18% functions) |
| v2 release-delta mutation run | `npm run test:contract:mutation` | PASS (49 mutants, 45 killed, 4 compile-invalid, 0 survivors, 100.0% score) |
| v2 full dependency mutation audit | `acton test --mutate --mutate-contract TonolithCoreV2 --mutation-levels critical,major --mutation-workers 2 --fuzz-seed 42` | OPEN (624 mutants, 566 killed, 29 survivors, 29 compile-invalid, 95.1% score) |

The raw branch-edge percentage remains below the guide's 90% branch threshold.
The repository gate uses source-level union line and blended thresholds over
the contract sources. The release-delta mutation command starts from
`67c7f302cb90abedbb2f85368e77f6f3948543eb`. The recorded full dependency audit
had 29 survivors, primarily in defensive queue and lookup branches. Targeted
reruns caught the two delivery-order mutations, 570 and 571, and the two
full-inbox mutations, 24 and 131, leaving 25 survivors.

The native TON validator reproduced an action rollback when a refund exceeded
the value remaining in an advance. The fixed build skips the optional refund,
commits the advance, and emits its batch event. The smoke run also verifies
stale-message rejection and external-message admission. [Native validator evidence](LOCAL_VALIDATOR.md)

## Gas and batching evidence

The refreshed Acton snapshot in [`../../benchmarks/gas-v2.json`](../../benchmarks/gas-v2.json)
measures these v2 message classes:

- `V2Advance`: 1,766–93,166 gas, average 30,039 across 181 samples;
- `V2DeliverInput`: 309–110,799 gas, average 25,831 across 37 samples;
- `V2DispatchOutput`: 1,799–18,637 gas, average 7,363 across 13 samples;
- `V2InputAccepted`: 309–143,907 gas, average 36,685 across 37 samples;
- `V2TopUp`: 1,960–2,946 gas, average 2,588 across 4 samples.

The complete candidate matrix is [`../../benchmarks/v2/batch-selection.json`](../../benchmarks/v2/batch-selection.json).
The selected value is `MAX_STEPS_PER_ADVANCE = 1`. Its measured worst-case
local contract gas is `47,538`, and its worst-case trace is `47,847` gas. The
2/4/8/16/32/64 candidates are not accepted by the immutable single-step
profile and are therefore not represented as accepted gas measurements. No
candidate can pass the guide's 40%-of-testnet-reference rule until a real
testnet reference exists. The native validator reads action counts, outbound
message sizes, and fee breakdowns from receipt cells. The deployment and head
data measurements record endpoint storage growth. Public measurements and
masterchain finality remain open. [Native validator evidence](LOCAL_VALIDATOR.md)

## Deterministic benchmark vectors

The checked-in vectors in [`../../benchmarks/v2/expected.json`](../../benchmarks/v2/expected.json)
are local-emulator evidence:

- Fibonacci: `1, 1, 2, 3, 5, 8, 13`; 97 instructions and 97 one-step batches;
  final state hash `8238d6bbcd507f4a3b9cba3b1ad48b2d88fd6ab11f7068b75340a3f0044a9f1f`;
- CRC-4: output `5`, 12 instructions;
- cellular automaton: output `0`, 50 instructions;
- counter pipeline: outputs `1, 2`, two acknowledgements;
- two-core 8-bit carry path: carry output `1`, two acknowledgements.

The local Acton and TypeScript Fibonacci runs produced identical outputs and
final state hashes. The TypeScript CLI derived the same address, code hash and
initial data hash that Acton reported from the Fibonacci StateInit.

## Testnet boundary

The testnet signing wallet received two transfers of 2 TON and held
3.999999998 TON after fees. Public v2 deployment and public fee measurements
are pending. TONCenter and TonAPI returned identical account state,
transaction BOCs, and decoded resource figures for the 98-transaction v1
account history. The read-only keeper and live verifier detected that the
derived v2 testnet account is
inactive. [Testnet validation runbook](TESTNET_VALIDATION.md)

When the local gates pass, use the procedure in
[`TESTNET_VALIDATION.md`](TESTNET_VALIDATION.md). Record every value from the
chain and explorer output there; never replace a missing value with an emulator
estimate.
