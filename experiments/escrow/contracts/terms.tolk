const PRIMARY: uint4 = 1
const BACKUP: uint4 = 2
const REFUND: uint4 = 3

enum EscrowError {
    Settled = 210
    Claim = 211
    Signature = 212
    Window = 213
    Policy = 214
    Funding = 215
    External = 216
}

struct EscrowPublicKeys {
    primary: uint256
    backup: uint256
    customer: uint256
    auditor: Cell<EscrowAuditKey>
}

struct EscrowAuditKey {
    key: uint256
}

struct EscrowRecipients {
    primary: address
    backup: address
    customer: address
}

struct EscrowTerms {
    nonce: uint256
    backupAt: uint32
    refundAt: uint32
    principal: coins
    keys: Cell<EscrowPublicKeys>
    recipients: Cell<EscrowRecipients>
}

struct EscrowStorage {
    settled: uint4
    terms: Cell<EscrowTerms>
    rom: cell?
}

struct (0x54455331) EscrowClaim {
    job: uint256
    action: uint4
}

struct (0x54455332) SettleEscrow {
    claim: Cell<EscrowClaim>
    signature: cell
    review: cell?
}

struct (0x54455333) EscrowSettled {
    job: uint256
    claimHash: uint256
    action: uint4
    principal: coins
}

struct EscrowEvidence {
    claimHash: uint256
    action: uint4
    phase: uint4
    audited: bool
}

fun authenticateEscrow(terms: EscrowTerms, job: uint256, message: SettleEscrow): EscrowEvidence {
    val claim = message.claim.load();
    assert (claim.job == job) throw EscrowError.Claim;
    assert (claim.action >= PRIMARY && claim.action <= REFUND) throw EscrowError.Claim;
    val now = blockchain.now();
    val phase = now < terms.backupAt ? PRIMARY : (now < terms.refundAt ? BACKUP : REFUND);
    // Fixed limits apply to every policy. A reviewed primary claim can use the backup window.
    assert (
        claim.action == phase || (claim.action == PRIMARY && phase == BACKUP)
    ) throw EscrowError.Window;
    val keys = terms.keys.load();
    val signer = claim.action == PRIMARY
        ? keys.primary
        : (claim.action == BACKUP ? keys.backup : keys.customer);
    val hash = message.claim.hash();
    assert (
        isSignatureValid(hash, message.signature.beginParse(), signer)
    ) throw EscrowError.Signature;
    if (message.review != null) {
        assert (
            isSignatureValid(hash, message.review!.beginParse(), keys.auditor.load().key)
        ) throw EscrowError.Signature;
    }
    return {
        claimHash: hash,
        action: claim.action,
        phase,
        audited: message.review != null,
    };
}

fun escrowRequest(body: slice, value: coins, storage: EscrowStorage): EscrowEvidence {
    assert (storage.settled == 0) throw EscrowError.Settled;
    assert (value >= ton("0.05")) throw EscrowError.Funding;
    val terms = storage.terms.load();
    assert (
        contract.getOriginalBalance() - value >= terms.principal + ton("0.05")
    ) throw EscrowError.Funding;
    return authenticateEscrow(
        terms,
        storage.terms.hash(),
        SettleEscrow.fromSlice(body, { assertEndAfterReading: true }),
    );
}

fun payEscrow(mutate storage: EscrowStorage, result: EscrowEvidence) {
    val terms = storage.terms.load();
    val recipients = terms.recipients.load();
    val dest = result.action == PRIMARY
        ? recipients.primary
        : (result.action == BACKUP ? recipients.backup : recipients.customer);
    storage.settled = result.action;
    contract.setData(storage.toCell());
    val payout = createMessage({ bounce: BounceMode.NoBounce, dest, value: terms.principal });
    payout.send(SEND_MODE_PAY_FEES_SEPARATELY);
    val settlementEvent = createExternalLogMessage({
        dest: createAddressNone(),
        body: EscrowSettled {
            job: storage.terms.hash(),
            claimHash: result.claimHash,
            action: result.action,
            principal: terms.principal,
        },
    });
    settlementEvent.send(SEND_MODE_REGULAR);
}
