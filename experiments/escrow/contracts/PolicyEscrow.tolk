import "@tonolith/v2/execution"
import "@tonolith/v2/memory"
import "@tonolith/v2/rom"
import "@tonolith/v2/types"
import "terms"

const POLICY_STEPS = 16

contract PolicyEscrow {
    storage: EscrowStorage
    incomingMessages: SettleEscrow
    incomingExternal: slice
    thrownErrors: EscrowError
}

fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) {
        return;
    }
    var storage = EscrowStorage.fromCell(contract.getData());
    val evidence = escrowRequest(in.body, in.valueCoins, storage);
    assert (storage.rom != null) throw EscrowError.Policy;
    assert (approvePolicy(storage.rom!, evidence)) throw EscrowError.Policy;
    payEscrow(mutate storage, evidence);
}

fun onExternalMessage(_body: slice) {
    throw EscrowError.External;
}

fun approvePolicy(rom: cell, evidence: EscrowEvidence): bool {
    val registers = evidence.action | (evidence.phase << 4) | ((evidence.audited ? 1 : 0) << 8);
    val memory = V2Memory {
        registers: V2Registers { packed: registers as uint64 }.toCell(),
        ram: zeroV2RamRoot(),
    };
    var core = V2CoreState {
        domain: DOMAIN_STATE_V2,
        staticCommitment: rom.hash(),
        status: STATUS_RUNNING_V2,
        faultCode: 0,
        pc: 0,
        accumulator: 0,
        flags: 0,
        epoch: 0,
        instructionCount: 0,
        advanceCount: 0,
        acceptedMessageCount: 0,
        outputCount: 0,
        inputCount: 0,
        nextOutputSequence: 0,
        commitments: V2CoreCommitments {
            outputCommitment: 0,
            inputCommitment: 0,
            epochHistoryCommitment: 0,
        }.toCell(),
        memory: memory.toCell(),
        queues: emptyV2Queues(),
    };
    val routes = emptyV2RecordRoot();
    var verdict: uint4 = 0;
    var remaining = POLICY_STEPS;
    while (remaining > 0 && core.status == STATUS_RUNNING_V2) {
        val word = v2RomWord(rom, core.pc);
        // Policies operate on fixed registers and return one OUT. Queue and yield effects are excluded.
        if ((word >> 12) == 15 && word != 0xF000 && word != 0xF001) {
            return false;
        }
        val output = v2ExecuteInstruction(
            mutate core,
            word,
            0,
            0,
            routes,
            0,
        );
        if (output != null) {
            verdict = output.value;
        }
        remaining -= 1;
    }
    return core.status == STATUS_HALTED_V2 && core.outputCount == 1 && verdict == 1;
}
