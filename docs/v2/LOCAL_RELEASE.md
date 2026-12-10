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
| Acton functional suite | `acton test --fuzz-seed 42` | PASS (58 tests) |
| TypeScript typecheck | `npm run typecheck` | PASS |
| TypeScript build | `npm run build` | PASS |
| TypeScript suite | `npm run test:coverage` | PASS (121 tests) |
| Clean-directory reproducibility | `tests/v2/reproducibility.test.ts` | PASS |
| Local Acton Fibonacci script | `acton script scripts/deploy-v2-fibonacci.tolk` | PASS (97 single-step advances, seven output events, final hash agrees with TypeScript) |
| Acton Fibonacci on a testnet fork | `acton script --fork-net testnet --fork-block-number 102645407 scripts/deploy-v2-fibonacci.tolk` | PASS (same 97 advances, seven outputs, and final state hash in fork emulation) |
| Native local validator | `node scripts/verify-local-validator.mjs --fibonacci --ton-dir <release-directory>` | PASS (97 replayed batch receipts, seven output events, stale rejection, phase measurements and balance reconciliation) |
| Native two-core carry | `node dist/tools/verify-v2-carry.js benchmarks/v2/carry-local-validator.json` | PASS (two bootstrap activations, three deliveries and acknowledgements, one idempotent duplicate, both cores halted) |
| Acton gas snapshot | `acton test --snapshot benchmarks/gas-v2.json --fuzz-seed 42` | PASS (snapshot checked in) |
| Acton source-level union coverage | `npm run test:contract:coverage` | PASS for repository gate (99.80% lines, 81.21% branch edges, 90.55% blended) |
| v2 raw branch coverage | `npm run test:contract:release-coverage` | OPEN (1,190/1,576 branch edges, 75.51% against a 90% threshold, 99.83% executable lines) |
| TypeScript coverage | `npm run test:coverage` | PASS (98.75% lines, 91.04% branches, 99.24% functions) |
| v2 release-delta mutation run | `npm run test:contract:mutation` | PASS (49 mutants, 45 killed, 4 compile-invalid, 0 survivors, 100.0% score) |
| v2 full dependency mutation audit | `acton test --mutate --mutate-contract TonolithCoreV2 --mutation-levels critical,major --mutation-workers 4 --fuzz-seed 42` | OPEN (624 mutants, 570 killed, 25 survivors, 29 compile-invalid, 95.8% score before the targeted rerun) |
| v2 bootstrap dependency mutation audit | `acton test --mutate --mutate-contract TonolithBootstrapV2 --mutation-levels critical,major --mutation-workers 3 --fuzz-seed 42` | OPEN (23 mutants, 21 killed, 2 survivors, 91.3% score) |

The release coverage command uses a single Acton report for all v2 contract
sources and counts single-site rows as well as multi-site rows. The repository
gate uses source-level union line and blended thresholds. The release-delta
mutation command starts from `67c7f302cb90abedbb2f85368e77f6f3948543eb`.
The latest full runtime audit caught the delivery-order and full-inbox
mutations from the previous record. The full-outbox page regression additionally
killed survivors 416 and 465. Rerunning all 25 survivors confirmed that 23
remain. The bootstrap audit still reports removal of its external-handler
throw and removal of `V2Storage.save` in the imported types module. The
bootstrap writes the activation cell directly, so that helper does not run in
the bootstrap contract.

Nine runtime survivors are equivalent along the deployed call paths. For
409, 490, 494, 496, 498, and 616, each lookup starts with `count` bounded by
`v2QueueCount` at 16, so `index >= count` already covers the changed endpoint.
The comparisons in 474 and 475 run only when the two fields differ. Mutation
476 could change ordering only for a matching epoch, port, and sequence, a
slot rejected by the delivery handler before it inserts the record. The
recorded Acton mutation counts include all survivors.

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

## Two-core carry and testnet boundary

Two authenticated one-time bootstrap activations resolved the circular peer
addresses on a private TON validator. The runtime was installed at each
precomputed address. The low core delivered `[0, 1]` and the high core output
`1`. Both halted. Exact message-cell hashes join each delivery and acknowledgement
across the two histories. The duplicate had the same before and after core
state hash. The archived core fee totals are 42,563,398 and 26,972,694 nanotons.
[Two-core carry evidence](CARRY_EVIDENCE.md)

The v2 public testnet evidence ledger remains pending with the local release
gates open. The public carry verifier checks receipt fees and masterchain and
shard references across TONCenter and TonAPI. [Testnet validation runbook](TESTNET_VALIDATION.md)
