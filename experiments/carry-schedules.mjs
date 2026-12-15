import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Address, Cell } from "@ton/core";
import { stateHash } from "../dist/packages/emulator/src/commitments.js";
import { advance, deliverInput } from "../dist/packages/emulator/src/executor.js";
import { STATUS } from "../dist/packages/isa/src/constants.js";
import { buildV2CarryDeployment } from "../dist/packages/sdk/src/carry.js";
import { verifyCarryEvidence } from "../dist/tools/verify-v2-carry.js";

const evidenceFile = new URL("../benchmarks/v2/carry-local-validator.json", import.meta.url);
const evidence = JSON.parse(await readFile(evidenceFile, "utf8"));
const verified = await verifyCarryEvidence(evidence);
assert(verified.verified && verified.network === "local-validator");
const descriptor = evidence.descriptor;
const plan = buildV2CarryDeployment({
  ...descriptor,
  bootstrapCode: Cell.fromBase64(descriptor.bootstrapCode),
  runtimeCode: Cell.fromBase64(descriptor.runtimeCode),
  initializer: Address.parse(descriptor.initializer),
});
const high = plan.cores[1];
const tick = (state) => advance(state, { rom: high.artifact.assembly.words }, {
  expectedAdvanceCount: state.advanceCount, expectedStateHash: stateHash(state),
  maxInstructions: 1, maxOutputs: 16,
});
const directOrder = verified.inputLinks.map(({ message }) => message);
const [lowNibble, duplicate, carry] = directOrder;
assert.equal(lowNibble.outputId, duplicate.outputId);
assert.equal(lowNibble.destinationPort, 0);
assert.equal(carry.destinationPort, 1);

function schedule(name, events) {
  let current = tick(high.runtime.initialState).state;
  let duplicateDeliveries = 0;
  let waitingAdvances = 0;
  const outputs = [];
  for (const event of events) {
    if (event === "advance") {
      const waiting = tick(current);
      assert.equal(waiting.executed, 0);
      assert.equal(waiting.state.status, STATUS.waitingInput);
      current = waiting.state;
      waitingAdvances += 1;
      continue;
    }
    const before = stateHash(current);
    const result = deliverInput(current, event);
    if (result.duplicate) {
      duplicateDeliveries += 1;
      assert.equal(stateHash(result.state), before);
      assert.equal(result.acknowledgement.destinationStateHash, before);
    }
    current = result.state;
  }
  for (let step = 0; step < 16 && current.status === STATUS.running; step += 1) {
    const batch = tick(current);
    current = batch.state;
    outputs.push(...batch.legacyOutputs.map(({ value }) => value));
  }
  assert.equal(current.status, STATUS.halted);
  assert.deepEqual(outputs, [1]);
  assert.equal(duplicateDeliveries, 1);
  assert.equal(current.inputCount, 2n);
  assert.throws(() => deliverInput(current, lowNibble), { code: "INVALID_EPOCH" });
  return {
    name,
    events: events.map((event) => event === "advance" ? event : event.destinationPort),
    outputs, waitingAdvances, duplicateDeliveries,
    programState: {
      pc: current.pc, status: current.status, accumulator: current.accumulator, flags: current.flags,
      registers: current.registers, ram: Buffer.from(current.ram).toString("hex"),
      instructions: Number(current.instructionCount),
    },
    inputCommitment: current.inputCommitment, finalStateHash: stateHash(current),
  };
}

const baseline = schedule("receipt-order", directOrder);
const reordered = schedule("carry-first", [carry, lowNibble, duplicate]);
const waiting = schedule("carry-first-with-early-advance", [carry, "advance", lowNibble, duplicate]);
assert.equal(baseline.finalStateHash, verified.cores[1].finalStateHash);
assert.deepEqual(reordered.programState, baseline.programState);
assert.deepEqual(waiting.programState, baseline.programState);
assert.notEqual(reordered.inputCommitment, baseline.inputCommitment);
assert.equal(waiting.inputCommitment, reordered.inputCommitment);
assert.notEqual(waiting.finalStateHash, reordered.finalStateHash);
console.log(JSON.stringify({
  evidence: "tonolith-emulator", runId: verified.runId,
  lateDelivery: "INVALID_EPOCH", schedules: [baseline, reordered, waiting],
}, null, 2));
