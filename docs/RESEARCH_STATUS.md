# Tonolith research status

*8 December 2026*

Feature development is paused at a reproducible baseline. The repository
records the processor, its toolchain, and the evidence for replaying its
execution. The application question remains open. Can independently authored
policies make shared settlement easier to extend and audit when work can finish
through several valid paths?

## What the experiments established

- **Public v1 testnet execution.** The Fibonacci run produced
  `1, 1, 2, 3, 5, 8, 13` in 97 one-instruction advances. The run record links
  the deployment and records its final state commitment. [Public testnet record](TESTNET.md)
- **Native v2 replay.** A private TON validator produced the same sequence in
  97 advances. The receipt-derived state matched the TypeScript emulator,
  and peak compute was 32,228 gas per advance. The v2 release record tracks
  the remaining public testnet work. [Validator evidence](v2/LOCAL_VALIDATOR.md)
  · [Release record](v2/LOCAL_RELEASE.md)
- **Explicit choices and checkpoint reuse.** An exploratory emulator run
  executed `YIELD` and 32 `NOP` instructions before reading a binary choice
  through `IN 0`. The branches emitted 2 and 9, then halted. Each branch
  reproduced its state hashes on replay. Reusing one checkpoint before
  `IN 0` reduced execution from 76 to 43 emulator instructions across the
  two branches. This measures prefix reuse in a constructed workload. The
  NLUS snapshot bound counts forward transitions and treats checkpoint
  operations as free. A TON implementation would also pay for transactions,
  storage, and any checkpoint operations it performs.
  [Tonolith input instruction](../packages/emulator/src/executor.ts#L550)
  · [NLUS snapshot model](https://github.com/EF-Code/non-deterministic-levin-search/blob/4ff05c4412a013a39859db3655e4255fd4e46d44/docs/snapshot-tradeoff.md)

## The application hypothesis

Consider escrow for work shared by independent operators. A primary worker
may finish a job, a backup may finish it after a timeout, or the customer
may become eligible for a refund. A published policy could accept a sequence
of actions and signed receipts that leads to an authorized payout. A proposer
can search for that sequence off-chain. An independent party can replay it
against the same policy to check the payout. The receipts authenticate the
statements under the policy's signer rules.

The hypothesis is that a stable settlement contract could accept several
independently authored policies as versioned program artifacts. The fixed
contract would enforce funds and settlement invariants. A separate policy
artifact would express which completion and recovery paths qualify.

## An experiment worth running

Implement the same escrow workflow twice, once directly in Tolk and once
with a reusable settlement contract and Tonolith policy artifacts. Give both
implementations the same signed receipts, deadlines, and payout rules. Use two
policy variants and exercise normal completion, backup takeover, and refund.
Measure changes to contract code and policy artifacts, verification cost and
transaction count, and whether an independent party reconstructs the same
payout. Count checkpoint storage and replay work separately if the search
uses NLUS.

A result that would justify resuming feature development is a concrete
workflow where independent policy authors can add a policy without changing
the settlement contract, independent reviewers can reconstruct the payout,
and the added on-chain cost fits the workflow.
