import "v2/types"

struct V2BootstrapStorage {
    initializer: address
    runtimeCodeHash: uint256
    runId: uint256
    coreId: uint16
}

struct (0x544E4C26) V2ActivateCore {
    code: cell
    data: Cell<V2Storage>
}

contract TonolithBootstrapV2 {
    author: "ef-code"
    version: "2.0.0"
    description: "One-time installation of a Tonolith v2 core at a peer-independent address"
    storage: V2BootstrapStorage
    incomingMessages: V2ActivateCore
    incomingExternal: slice
    thrownErrors: ErrorsV2
}

fun onInternalMessage(in: InMessage) {
    val bootstrap = V2BootstrapStorage.fromCell(contract.getData());
    assert (in.senderAddress == bootstrap.initializer) throw ErrorsV2.UnauthorizedPeer;
    val activation = V2ActivateCore.fromSlice(in.body, { assertEndAfterReading: true });
    assert (activation.code.hash() == bootstrap.runtimeCodeHash) throw ErrorsV2.InvalidStorage;
    val storage = activation.data.load();
    assert (storage.magic == TONOLITH_MAGIC_V2) throw ErrorsV2.InvalidStorage;
    assert (storage.schemaVersion == SCHEMA_VERSION_V2) throw ErrorsV2.InvalidVersion;
    assert (storage.isaVersion == ISA_VERSION_V2) throw ErrorsV2.InvalidVersion;
    assert (storage.abiVersion == ABI_VERSION_V2) throw ErrorsV2.InvalidVersion;
    assert (storage.protocolVersion == PROTOCOL_VERSION_V2) throw ErrorsV2.InvalidVersion;
    val identity = storage.identity.load();
    assert (identity.runId == bootstrap.runId) throw ErrorsV2.InvalidRun;
    assert (identity.coreId == bootstrap.coreId) throw ErrorsV2.InvalidStorage;
    contract.setData(activation.data);
    contract.setCodePostponed(activation.code);
}

fun onExternalMessage(_in: slice) {
    throw ErrorsV2.ExternalMessageRejected;
}
