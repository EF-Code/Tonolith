import { stateHash } from "../../emulator/src/commitments.js";
import type { V2State } from "../../emulator/src/model.js";
import type { TraceStateSnapshot } from "./schema.js";

export function snapshotTraceState(state: V2State): TraceStateSnapshot {
  return {
    stateHash: stateHash(state),
    pc: state.pc,
    accumulator: state.accumulator,
    flags: state.flags,
    epoch: state.epoch.toString(),
    instructionCount: state.instructionCount.toString(),
    advanceCount: state.advanceCount.toString(),
    status: state.status,
    outputCommitment: state.outputCommitment,
    inputCommitment: state.inputCommitment,
    inboxCount: state.inbox.length,
    outboxCount: state.outbox.length,
  };
}
