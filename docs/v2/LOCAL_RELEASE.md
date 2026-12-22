# Tonolith v2 local release record

The single-step v2 build passed local validation for the two-core testnet
carry. The bootstrap and runtime code cells match the private validator
capture. This record covers the local checks. Public receipts have their
own [testnet ledger](TESTNET_VALIDATION.md).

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
| Acton functional suite | `acton test --fuzz-seed 42` | PASS (61 tests) |
| TypeScript typecheck | `npm run typecheck` | PASS |
| TypeScript build | `npm run build` | PASS |
| TypeScript suite | `npm run test:coverage` | PASS (121 tests before deployment, 122 with the public replay in `npm test`) |
| Clean-directory reproducibility | `tests/v2/reproducibility.test.ts` | PASS |
| Local Acton Fibonacci script | `acton script scripts/deploy-v2-fibonacci.tolk` | PASS (97 single-step advances, seven output events, final hash agrees with TypeScript) |
| Acton Fibonacci on a testnet fork | `acton script --fork-net testnet --fork-block-number 102645407 scripts/deploy-v2-fibonacci.tolk` | PASS (same 97 advances, seven outputs, and final state hash in fork emulation) |
| Native local validator | `node scripts/verify-local-validator.mjs --fibonacci --ton-dir <release-directory>` | PASS (97 replayed batch receipts, seven output events, stale rejection, phase measurements and balance reconciliation) |
| Native two-core carry | `node dist/tools/verify-v2-carry.js benchmarks/v2/carry-local-validator.json` | PASS (two bootstrap activations, three deliveries and acknowledgements, one idempotent duplicate, both cores halted) |
| Acton gas snapshot | `acton test --snapshot benchmarks/gas-v2.json --fuzz-seed 42` | PASS (snapshot checked in) |
| Acton source-level union coverage | `npm run test:contract:coverage` | PASS for repository gate (99.80% lines, 95.11% branch edges, 98.02% blended) |
| v2 raw branch coverage | `npm run test:contract:release-coverage` | PASS (870/946 edges, 91.97% against a 90% threshold, 1,156/1,158 executable lines) |
| TypeScript coverage | `npm run test:coverage` | PASS (98.75% lines, 91.04% branches, 99.24% functions) |
| v2 release-delta mutation run | `npm run test:contract:mutation` | PASS (49 mutants, 45 killed, 4 compile-invalid, 0 survivors, 100.0% score) |
| v2 full dependency mutation audit | `acton test tests --exclude tests/tonolith.test.tolk --mutate --mutate-contract TonolithCoreV2 --mutation-levels critical,major --mutation-workers 3 --fuzz-seed 42` | Reviewed (624 mutants, 572 killed, 23 survivors, 29 compile-invalid, 96.1% raw score) |
| v2 helper mutations | `node scripts/check-v2-queue-mutants.mjs` | PASS (21 of the 23 survivors caught in isolated helper tests, two equivalent comparisons) |
| v2 bootstrap dependency mutation audit | `acton test tests/v2_bootstrap.test.tolk --mutate --mutate-contract TonolithBootstrapV2 --mutation-levels critical,major --mutation-workers 2 --fuzz-seed 42` | Reviewed (23 mutants, 22 killed, one unused helper, 95.7% raw score) |

### Coverage and mutation review

Acton 1.0.0 previously attributed branches from omitted test sources to
contract expressions. For example, 98 edges appeared on two unconditional
`.hash()` calls in `commitments.tolk`. Enabling test and wrapper source maps
keeps those branches with their callers. The release command still counts
every branch site reported for the v2 contracts in one Acton run. Independent
expected states for NOP and input consumption also replaced calls to the
instruction executor in the test oracle. The 90% release threshold is unchanged.

The release-delta mutation baseline is `67c7f302cb90abedbb2f85368e77f6f3948543eb`.
Acton's contract mutation run replaces the compiled contract. Imported test
helpers still use the original code. The [helper check](../../scripts/check-v2-queue-mutants.mjs)
applies each surviving edit below to a temporary copy of the dependency,
recompiles the [boundary tests](../../tests/v2_queue_bounds.test.tolk) and checks
that the unmodified tests pass before and after the run.

- 417, 418, 420–422, 466, 467, 469, 470, 477, 501, 503, 504 and 510 alter queue
  bounds. Tests use inconsistent logical counts and physical slots to isolate
  these checks from downstream page guards.
- 409, 490, 494, 496, 498 and 616 alter the fixed recursion bound. The public
  callers cap counts at 16. The helper test supplies 17 and starts at index 16.
- 476 accepts equality in the last ordering comparison. The helper test
  compares a record with itself.
- 474 and 475 change `<` to `<=` for destination epoch and port respectively.
  Each comparator is reached only after the same operands compare unequal.
  The two operations have identical truth values there.

A child TVM now checks external rejection on the compiled bootstrap, catching
mutation 10. For bootstrap mutation 23, removing `contract.setData(self.toCell())`
from the unused `V2Storage.save` helper in an isolated build reproduced the
exact bootstrap code hash `ce5e6477e2ed570fec24df2877aacbfcdf5a75b0928a0e75ebc2bcaa1b076eaf`.
The bootstrap installs the supplied data cell directly. These reviews preserve
the raw Acton survivor counts.

The native TON validator reproduced an action rollback when a refund exceeded
the value remaining in an advance. The fixed build skips the optional refund,
commits the advance, and emits its batch event. The smoke run also verifies
stale-message rejection and external-message admission. [Native validator evidence](LOCAL_VALIDATOR.md)

## Gas and batching evidence

The refreshed Acton snapshot in [`../../benchmarks/gas-v2.json`](../../benchmarks/gas-v2.json)
measures these v2 message classes:

- `V2ActivateCore` used 766–2,891 gas, average 1,689 across 12 samples.
- `V2Advance`: 1,766–93,166 gas, average 30,019 across 182 samples;
- `V2DeliverInput`: 309–110,851 gas, average 29,863 across 41 samples;
- `V2DispatchOutput`: 1,799–18,637 gas, average 7,363 across 13 samples;
- `V2InputAccepted`: 309–143,907 gas, average 33,957 across 40 samples;
- `V2TopUp`: 1,960–2,946 gas, average 2,588 across 4 samples.

The complete candidate matrix is [`../../benchmarks/v2/batch-selection.json`](../../benchmarks/v2/batch-selection.json).
The selected value is `MAX_STEPS_PER_ADVANCE = 1`. Its measured worst-case
local contract gas is `47,538`, and its worst-case trace is `47,847` gas. The
2/4/8/16/32/64 candidates are not accepted by the immutable single-step
profile and are therefore not represented as accepted gas measurements. The public carry subsequently measured a peak of 50,098
gas for a single advance. That observation does not qualify a larger batch
size under the guide's 40% rule. The native validator reads action counts, outbound
message sizes, and fee breakdowns from receipt cells. The deployment and head
data measurements record endpoint storage growth. The public carry is tracked separately from the Fibonacci measurements. [Native validator evidence](LOCAL_VALIDATOR.md)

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

## Two-core carry and testnet boundary

Two authenticated one-time bootstrap activations resolved the circular peer
addresses on a private TON validator. The runtime was installed at each
precomputed address. The low core delivered `[0, 1]` and the high core output
`1`. Both halted. Exact message-cell hashes join each delivery and acknowledgement
across the two histories. The duplicate had the same before and after core
state hash. The archived core fee totals are 42,563,398 and 26,972,694 nanotons.
[Two-core carry evidence](CARRY_EVIDENCE.md)

The public carry verifier checks receipt fees and masterchain and
shard references across TONCenter and TonAPI. [Testnet validation runbook](TESTNET_VALIDATION.md)
