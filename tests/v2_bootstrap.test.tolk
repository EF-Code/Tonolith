import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@contracts/TonolithBootstrapV2"
import "@wrappers/TonolithCoreV2.gen"
import "@contracts/v2/types"
import "../scripts/deploy-v2-fibonacci"

fun sendActivationForTest(
    init: ContractState,
    sender: address,
    runtime: cell,
    storage: V2Storage,
): SendResultList {
    return net.send(
        sender,
        createMessage({
            bounce: BounceMode.NoBounce,
            value: ton("0.2"),
            dest: { stateInit: init },
            body: V2ActivateCore {
                code: runtime,
                data: storage.toCell(),
            },
        }),
    );
}

get fun `test v2 bootstrap installs the pinned runtime at a peer-independent address`() {
    val initializer = testing.treasury("initializer").address;
    val outsider = testing.treasury("outsider").address;
    val runtime = build("TonolithCoreV2");
    var storage = fibonacciStorage();
    val identity = storage.identity.load();
    val bootstrap = V2BootstrapStorage {
        initializer,
        runtimeCodeHash: runtime.hash(),
        runId: identity.runId,
        coreId: identity.coreId,
    };
    val init = ContractState {
        code: build("TonolithBootstrapV2"),
        data: bootstrap.toCell(),
    };
    val address = AutoDeployAddress { stateInit: init }.calculateAddress();
    val core = TonolithCoreV2.fromAddress(address);
    expect(sendActivationForTest(init, outsider, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.UnauthorizedPeer,
    });
    expect(
        sendActivationForTest(init, initializer, beginCell().endCell(), storage),
    ).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidStorage,
    });
    storage.magic = 0;
    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidStorage,
    });
    storage.magic = TONOLITH_MAGIC_V2;
    storage.schemaVersion = 0;
    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidVersion,
    });
    storage.schemaVersion = SCHEMA_VERSION_V2;
    storage.isaVersion = 0;
    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidVersion,
    });
    storage.isaVersion = ISA_VERSION_V2;
    storage.abiVersion = 0;
    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidVersion,
    });
    storage.abiVersion = ABI_VERSION_V2;
    storage.protocolVersion = 0;
    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidVersion,
    });
    storage.protocolVersion = PROTOCOL_VERSION_V2;
    var wrongIdentity = identity;
    wrongIdentity.runId = 0;
    storage.identity = wrongIdentity.toCell();
    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidRun,
    });
    wrongIdentity.runId = identity.runId;
    wrongIdentity.coreId = 1;
    storage.identity = wrongIdentity.toCell();
    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.InvalidStorage,
    });
    storage.identity = identity.toCell();
    val activation = V2ActivateCore {
        code: runtime,
        data: storage.toCell(),
    };
    val trailing = beginCell()
        .storeSlice(activation.toCell().beginParse())
        .storeBool(true)
        .endCell();
    expect(
        net.send(
            initializer,
            createMessage({
                bounce: BounceMode.NoBounce,
                value: ton("0.2"),
                dest: { stateInit: init },
                body: trailing,
            }),
        ),
    ).toHaveFailedTx({ to: address, exitCode: 9 });
    expect(net.sendExternal(net.createExternalMessage(address, activation))).toBeNull();

    expect(
        sendActivationForTest(init, initializer, runtime, storage),
    ).toHaveSuccessfulTx<V2ActivateCore>();
    expect(core.getRunIdV2()).toEqual(identity.runId);
    expect(core.getCoreStateHashV2()).toEqual(storage.core.hash());

    expect(sendActivationForTest(init, initializer, runtime, storage)).toHaveFailedTx({
        to: address,
        exitCode: ErrorsV2.UnknownMessage,
    });
    expect(core.getCoreStateHashV2()).toEqual(storage.core.hash());
}

// SAFETY: The child VM receives the five ordinary external entry arguments.
// Its rejected call returns the exception argument followed by the exit code.
fun runExternalEntry(
    balance: int,
    value: int,
    msg: cell,
    body: slice,
    selector: int,
    code: slice,
): (int, int)
    asm "5 PUSHINT" "SWAP" "1 RUNVM"

get fun `test v2 bootstrap rejects external activation with the specified exit code`() {
    // net.sendExternal returns null for any unaccepted message, including an
    // accidental normal return. Inspect the compiled entry point directly.
    val empty = createEmptyCell();
    val (_, exitCode) = runExternalEntry(
        0,
        0,
        empty,
        empty.beginParse(),
        -1,
        build("TonolithBootstrapV2").beginParse(),
    );
    expect(exitCode).toEqual(191);
}
