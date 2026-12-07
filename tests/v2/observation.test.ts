import assert from "node:assert/strict";
import test from "node:test";
import { beginCell, Cell } from "@ton/core";
import { buildArtifact } from "../../packages/artifact/src/manifest.js";
import { coreStateCell, stateHash } from "../../packages/emulator/src/commitments.js";
import { advance } from "../../packages/emulator/src/executor.js";
import { DOMAIN, STATUS, TONOLITH_MAGIC } from "../../packages/isa/src/constants.js";
import { buildV2StateInitFromArtifact, decodeV2CoreObservation } from "../../packages/sdk/src/index.js";

function withRef(cell: Cell, index: number, reference: Cell): Cell {
  return new Cell({ bits: cell.bits, refs: cell.refs.map((ref, offset) => offset === index ? reference : ref) });
}

const routes = [{ sourceCoreId: 0, sourcePort: 0, destinationCoreId: 1, destinationPort: 2, delay: 1, maxRecordsPerEpoch: 16 }];
const artifact = buildArtifact(`${"OUTP 0\n".repeat(6)}HALT\n`, { name: "observation", routes });
const deployment = buildV2StateInitFromArtifact(beginCell().storeUint(1, 1).endCell(), artifact);

test("SDK observes a single state cell and enumerates every populated outbox page", () => {
  let state = deployment.initialState;
  assert.deepEqual(decodeV2CoreObservation(deployment.data).pendingOutputs, []);
  for (let index = 0; index < 7; index += 1) {
    state = advance(state, { rom: artifact.assembly.words }, {
      expectedAdvanceCount: state.advanceCount,
      expectedStateHash: stateHash(state),
      maxInstructions: 1,
      maxOutputs: 1,
    }).state;
  }
  const data = withRef(deployment.data, 1, coreStateCell(state));
  assert.deepEqual(decodeV2CoreObservation(data), {
    coreId: 0,
    runId: artifact.manifest.runId,
    advanceCount: 7n,
    inputCount: 0n,
    status: STATUS.halted,
    stateHash: stateHash(state),
    pendingOutputs: state.outbox.map(({ outputId }) => ({ outputId })),
  });
});

test("SDK detects drift in observed TON storage and malformed queue cells", () => {
  const data = deployment.data;
  assert.throws(() => decodeV2CoreObservation(beginCell().storeUint(0, 32).endCell()), /magic/);
  for (let version = 0; version < 4; version += 1) {
    const header = beginCell().storeUint(TONOLITH_MAGIC, 32);
    for (let index = 0; index < 4; index += 1) header.storeUint(index === version ? 3 : 2, 16);
    assert.throws(() => decodeV2CoreObservation(header.endCell()), /versions/);
  }
  assert.throws(() => decodeV2CoreObservation(withRef(data, 2, Cell.EMPTY)), /immutable roots/);
  const network = data.refs[3]!;
  for (const index of [0, 1]) {
    assert.throws(() => decodeV2CoreObservation(withRef(data, 3, withRef(network, index, Cell.EMPTY))), /immutable roots/);
  }
  const identity = data.refs[0]!;
  const identityTail = identity.beginParse().skip(16 + 256);
  const changedIdentity = beginCell().storeUint(0, 16).storeUint(0n, 256).storeSlice(identityTail).endCell();
  assert.throws(() => decodeV2CoreObservation(withRef(data, 0, changedIdentity)), /static commitment/);
  const core = data.refs[1]!;
  assert.throws(() => decodeV2CoreObservation(withRef(data, 1, beginCell().storeUint(0, 32).endCell())), /core state/);
  const changedCore = beginCell().storeUint(DOMAIN.state, 32).storeUint(0n, 256).endCell();
  assert.throws(() => decodeV2CoreObservation(withRef(data, 1, changedCore)), /core state/);
  const corePrefix = core.beginParse().loadBits(32 + 256);
  const badStatus = beginCell().storeBits(corePrefix).storeUint(7, 3).endCell();
  assert.throws(() => decodeV2CoreObservation(withRef(data, 1, badStatus)), /status/);

  const queues = core.refs[2]!;
  const checkOutbox = (outbox: Cell) => decodeV2CoreObservation(withRef(data, 1, withRef(core, 2, withRef(queues, 1, outbox))));
  assert.throws(() => checkOutbox(beginCell().storeUint(17, 5).endCell()), /protocol bound/);
  const malformed = beginCell().storeUint(1, 5).storeRef(beginCell().storeUint(0, 3).endCell()).endCell();
  assert.throws(() => checkOutbox(malformed), /page count/);
  const record = beginCell().storeUint(DOMAIN.input, 32).endCell();
  const page = beginCell().storeUint(1, 3).storeRef(record).endCell();
  assert.throws(() => checkOutbox(beginCell().storeUint(1, 5).storeRef(page).endCell()), /non-output/);
});
