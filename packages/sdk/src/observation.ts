import type { Cell } from "@ton/core";
import { staticCommitment } from "../../artifact/src/commitments.js";
import { ABI_VERSION, DOMAIN, ISA_VERSION, MAX_OUTPUT_RECORDS, PROTOCOL_VERSION, SCHEMA_VERSION, STATUS, TONOLITH_MAGIC, type CoreStatus } from "../../isa/src/constants.js";

export interface V2CoreObservation {
  readonly coreId: number;
  readonly runId: string;
  readonly stateHash: string;
  readonly status: CoreStatus;
  readonly advanceCount: bigint;
  readonly inputCount: bigint;
  readonly pendingOutputs: readonly { readonly outputId: string }[];
}

/** Read a keeper observation from a single current account data cell. */
export function decodeV2CoreObservation(data: Cell): V2CoreObservation {
  const storage = data.beginParse();
  if (storage.loadUint(32) !== TONOLITH_MAGIC) throw new Error("account data lacks the Tonolith v2 magic");
  const schemaVersion = storage.loadUint(16);
  const isaVersion = storage.loadUint(16);
  const abiVersion = storage.loadUint(16);
  const protocolVersion = storage.loadUint(16);
  if (schemaVersion !== SCHEMA_VERSION || isaVersion !== ISA_VERSION || abiVersion !== ABI_VERSION || protocolVersion !== PROTOCOL_VERSION) {
    throw new Error("account data has unsupported Tonolith versions");
  }
  const identity = storage.loadRef().beginParse();
  const coreCell = storage.loadRef();
  const rom = storage.loadRef();
  const network = storage.loadRef().beginParse();
  storage.endParse();

  const coreId = identity.loadUint(16);
  const runId = identity.loadBuffer(32).toString("hex");
  const commitment = identity.loadBuffer(32).toString("hex");
  const programId = identity.loadBuffer(32).toString("hex");
  const roots = identity.loadRef().beginParse();
  identity.endParse();
  const romRoot = roots.loadBuffer(32).toString("hex");
  const routeRoot = roots.loadBuffer(32).toString("hex");
  const limitsHash = roots.loadBuffer(32).toString("hex");
  const peerCommitment = roots.loadRef().beginParse();
  roots.endParse();
  const peerRoot = peerCommitment.loadBuffer(32).toString("hex");
  peerCommitment.endParse();
  if (rom.hash().toString("hex") !== romRoot || network.loadRef().hash().toString("hex") !== routeRoot ||
    network.loadRef().hash().toString("hex") !== peerRoot) {
    throw new Error("account data does not match its immutable roots");
  }
  network.endParse();
  if (staticCommitment({ schemaVersion, isaVersion, abiVersion, protocolVersion, coreId, runId, programId, romRoot, routeRoot, limitsHash, peerRoot }) !== commitment) {
    throw new Error("account static commitment does not match its identity");
  }

  const core = coreCell.beginParse();
  if (core.loadUint(32) !== DOMAIN.state || core.loadBuffer(32).toString("hex") !== commitment) {
    throw new Error("account core state does not match its identity");
  }
  const status = core.loadUint(3);
  if (status > STATUS.faulted) throw new Error("account core status is invalid");
  core.skip(8 + 10 + 4 + 2); // Fault code, PC, accumulator, and flags.
  core.skip(64 + 64); // Epoch and instruction count.
  const advanceCount = core.loadUintBig(64);
  core.skip(64 + 64); // Accepted message and output counts.
  const inputCount = core.loadUintBig(64);
  core.skip(128); // Per-port output sequences.
  core.loadRef(); // Commitments.
  core.loadRef(); // Memory.
  const queues = core.loadRef().beginParse();
  core.endParse();
  queues.loadRef(); // Inbox.
  const pendingOutputs = readPendingOutputs(queues.loadRef());
  queues.endParse();
  return { coreId, runId, status: status as CoreStatus, advanceCount, inputCount, stateHash: coreCell.hash().toString("hex"), pendingOutputs };
}

function readPendingOutputs(root: Cell): V2CoreObservation["pendingOutputs"] {
  const queue = root.beginParse();
  const count = queue.loadUint(5);
  if (count > MAX_OUTPUT_RECORDS) throw new Error("account outbox exceeds the protocol bound");
  const outputs: { outputId: string }[] = [];
  for (let pageIndex = 0; pageIndex < 4; pageIndex += 1) {
    const page = queue.loadRef().beginParse();
    const size = page.loadUint(3);
    if (size !== Math.min(4, count - outputs.length)) throw new Error("account outbox page count is invalid");
    for (let offset = 0; offset < size; offset += 1) {
      const record = page.loadRef().beginParse();
      if (record.loadUint(32) !== DOMAIN.output) throw new Error("account outbox contains a non-output record");
      outputs.push({ outputId: record.loadBuffer(32).toString("hex") });
      record.skip(16 + 16 + 64 + 64 + 4 + 4 + 8 + 4 + 64 + 256);
      record.endParse();
    }
    page.endParse();
  }
  queue.endParse();
  return outputs;
}
