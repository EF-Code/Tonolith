import "terms"

contract DirectReviewedEscrow {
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
    assert (evidence.action == evidence.phase || evidence.audited) throw EscrowError.Policy;
    payEscrow(mutate storage, evidence);
}

fun onExternalMessage(_body: slice) {
    throw EscrowError.External;
}
