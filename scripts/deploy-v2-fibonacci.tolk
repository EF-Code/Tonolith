import "@acton/io"
import "@acton/emulation/network"
import "@acton/emulation/scripts"
import "@acton/testing/assert"
import "@acton/tlb/either"
import "@acton/types/transaction"
import "@wrappers/TonolithCoreV2.gen"
import "@contracts/v2/memory"
import "@contracts/v2/rom"
import "@contracts/v2/types"

const V2_RUN_ID: uint256 = 0x9d74f5c6d97a5cca67a4f8811b67bc49e2ec29d0f04f09fc1c07a045518a1ca3
const V2_PROGRAM_ID: uint256 = 0xe140cb991c86e81663dbe688da3e6a2b18d14b260b0aca0a0c7b1381707a7dda
const V2_ROM_ROOT: uint256 = 0x029ccf15774f680518705bb7c8be4b2ca92f34a4ceb9c963e55609225398c748
const V2_RAM_ROOT: uint256 = 0xed807133df392920f6ed73d30ab7e67ecaee528d940e1be1ea8e44cd25031b8e
const V2_ROUTE_ROOT: uint256 = 0x9e548d24c3c980ff9fe617f92286289613d6deae0b0da0cbe88aa8a51e6d9bcb
const V2_LIMITS_HASH: uint256 = 0xf8d3ee4ee34e55e437aa1decfa2742d81aa6d623beec67c9394d736376beb1fb
const V2_STATIC_COMMITMENT: uint256 = 0x2c5978dc7ca91a1899cd345f5e9232500f50670ac7612fddb30f64eb879677f9
const V2_FINAL_STATE: uint256 = 0x8238d6bbcd507f4a3b9cba3b1ad48b2d88fd6ab11f7068b75340a3f0044a9f1f

fun main() {
    val deployer = scripts.wallet("tonolith-testnet");
    val core = TonolithCoreV2.fromStorage(fibonacciStorage());
    val init = core.stateInit;
    if (init != null) {
        println("INIT|{}|{}|{}", core.address, init.code.hash(), init.data.hash());
    }
    ensureFibonacciDeployed(core, deployer.address);
    Assert.equal(core.getRunIdV2(), V2_RUN_ID, "Fibonacci run identity");
    Assert.equal(core.getStaticCommitmentV2(), V2_STATIC_COMMITMENT, "Fibonacci static commitment");
    println("DEPLOY|{}|{}|{}", core.address, core.getProgramIdV2(), core.getRomRootV2());
    println(
        "COMMIT|{}|{}|{}",
        core.getRouteRootV2(),
        core.getStaticCommitmentV2(),
        core.getCoreStateHashV2(),
    );

    runFibonacciTicks(core, deployer.address, 97);
    Assert.equal(core.getStatusV2(), STATUS_HALTED_V2, "Fibonacci must halt");
    Assert.equal(core.getOutputCountV2(), 7, "Fibonacci output count");
    Assert.equal(core.getInstructionCountV2(), 97, "Fibonacci instruction count");
    Assert.equal(core.getCoreStateHashV2(), V2_FINAL_STATE, "Fibonacci final state commitment");
    println(
        "FINAL|{}|{}|{}|{}",
        core.getStatusV2(),
        core.getOutputCountV2(),
        core.getInstructionCountV2(),
        core.getCoreStateHashV2(),
    );
}

fun ensureFibonacciDeployed(core: TonolithCoreV2, sender: address) {
    val account = scripts.fetchAccountState(core.address);
    if (account != null) {
        val state = account.storage.state;
        if (state is TlbAccountStateActive) {
            Assert.equal(
                state.stateInit.code!.hash(),
                core.stateInit!.code.hash(),
                "Fibonacci code hash",
            );
            return;
        }
        if (state is TlbAccountStateFrozen) {
            Assert.fail("Fibonacci account is frozen");
        }
    }
    val deployed = core.deploy(sender, { value: ton("1") }).waitForTrace();
    if (deployed == null || deployed.findTransaction({ to: core.address, success: true }) == null) {
        Assert.fail("Fibonacci deployment was not observed as successful");
    }
    println(deployed);
}

fun runFibonacciTicks(core: TonolithCoreV2, sender: address, maxTicks: int) {
    var ticks = 0;
    while (core.getStatusV2() == STATUS_RUNNING_V2 && ticks < maxTicks) {
        val advanceCount = core.getAdvanceCountV2();
        val stateHash = core.getCoreStateHashV2();
        val tick = core
            .sendV2Advance(
                sender,
                ABI_VERSION_V2,
                advanceCount,
                V2_RUN_ID,
                advanceCount,
                stateHash,
                MAX_STEPS_PER_ADVANCE_V2,
                MAX_OUTPUT_RECORDS_V2,
                { value: ton("0.01") },
            )
            .waitForTrace();
        if (
            tick == null || tick.findTransaction<V2Advance>({ to: core.address, success: true }) ==
            null
        ) {
            Assert.fail("Fibonacci advance was not observed as successful");
        }
        println(tick);
        val batchMessage = tick.findExternalOutMessage<V2BatchAdvanced>({ from: core.address });
        if (batchMessage == null) {
            Assert.fail("Fibonacci advance did not emit its batch event");
        }
        val batch = match (batchMessage.body) {
            TlbEitherLeft => batchMessage.body.value,
            TlbEitherRight => batchMessage.body.value.load(),
        };
        val detail = batch.detail.load();
        val nextHash = core.getCoreStateHashV2();
        Assert.equal(batch.advanceCount, advanceCount + 1, "Fibonacci batch counter");
        Assert.equal(batch.stepsExecuted, 1, "Fibonacci steps per batch");
        Assert.equal(detail.previousStateHash, stateHash, "Fibonacci previous state commitment");
        Assert.equal(detail.nextStateHash, nextHash, "Fibonacci next state commitment");
        Assert.equal(core.getAdvanceCountV2(), advanceCount + 1, "Fibonacci live advance counter");
        if (batch.outputsProduced > 0) {
            val output = tick.findExternalOutMessage<V2LegacyOutputCommitted>({ from: core.address });
            if (output == null) {
                Assert.fail("Fibonacci OUT did not emit its output event");
            }
            val record = match (output.body) {
                TlbEitherLeft => output.body.value,
                TlbEitherRight => output.body.value.load(),
            };
            Assert.equal(
                record.instructionCount,
                batch.endInstructionCount,
                "Fibonacci output instruction",
            );
            println("OUTPUT|{}|{}", batch.advanceCount, record.value);
        }
        println(
            "STATE|{}|{}|{}|{}|{}",
            batch.advanceCount,
            batch.advanceCount,
            core.getInstructionCountV2(),
            core.getPcV2(),
            core.getAccumulatorV2(),
        );
        println("STATE2|{}|{}", core.getOutputCountV2(), nextHash);
        ticks += 1;
    }
}

fun fibonacciStorage(): V2Storage {
    val routes = emptyV2RecordRoot();
    val peers = emptyV2RecordRoot();
    val staticRoots = V2StaticRoots {
        romRoot: V2_ROM_ROOT,
        routeRoot: V2_ROUTE_ROOT,
        limitsHash: V2_LIMITS_HASH,
        peers: V2PeerRoots { peerRoot: peers.hash() }.toCell(),
    }.toCell();
    val identity = V2StaticData {
        coreId: 0,
        runId: V2_RUN_ID,
        staticCommitment: V2_STATIC_COMMITMENT,
        programId: V2_PROGRAM_ID,
        roots: staticRoots,
    }.toCell();
    val core = V2CoreState {
        domain: DOMAIN_STATE_V2,
        staticCommitment: V2_STATIC_COMMITMENT,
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
        memory: zeroV2Memory(),
        queues: emptyV2Queues(),
    }.toCell();
    return V2Storage {
        magic: TONOLITH_MAGIC_V2,
        schemaVersion: SCHEMA_VERSION_V2,
        isaVersion: ISA_VERSION_V2,
        abiVersion: ABI_VERSION_V2,
        protocolVersion: PROTOCOL_VERSION_V2,
        identity,
        core,
        rom: fibonacciRom(),
        network: V2NetworkData { routes, peers }.toCell(),
    };
}

fun fibonacciRom(): Cell<V2RomRoot> {
    val firstHalf = beginCell()
        .storeUint(0x1001, 16)
        .storeUint(0x3000, 16)
        .storeUint(0x1001, 16)
        .storeUint(0x3001, 16)
        .storeUint(0x1007, 16)
        .storeUint(0x3002, 16)
        .storeUint(0x2000, 16)
        .storeUint(0xF001, 16)
        .storeUint(0x2002, 16)
        .storeUint(0xF008, 16)
        .storeUint(0x3002, 16)
        .storeUint(0xD014, 16)
        .storeUint(0x2000, 16)
        .storeUint(0x4001, 16)
        .storeUint(0x3003, 16)
        .storeUint(0x2001, 16)
        .toSlice()
        .loadUint(256) as uint256;
    val secondHalf = beginCell()
        .storeUint(0x3000, 16)
        .storeUint(0x2003, 16)
        .storeUint(0x3001, 16)
        .storeUint(0xC006, 16)
        .storeUint(0xF000, 16)
        .storeUint(0, 176)
        .toSlice()
        .loadUint(256) as uint256;
    return v2RomWithFirstLeaf(
        V2RomLeaf { firstHalf, secondHalf }.toCell(),
    );
}
