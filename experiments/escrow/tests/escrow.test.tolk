import "@acton/build"
import "@acton/fmt"
import "@acton/fs"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "../contracts/terms"

struct FixtureCase {
    index: uint8
    now: uint32
    strictExit: uint8
    reviewedExit: uint8
    terms: Cell<EscrowTerms>
    body: Cell<SettleEscrow>
    next: cell?
}

fun checkEscrow(
    code: cell,
    rom: cell?,
    fixture: FixtureCase,
    exit: int,
    keeper: address,
    implementation: int,
) {
    val state = EscrowStorage {
        settled: 0,
        terms: fixture.terms,
        rom,
    };
    val account = AutoDeployAddress { stateInit: { code, data: state.toCell() } };
    val dest = account.calculateAddress();
    val funding = net.send(
        keeper,
        createMessage({
            bounce: BounceMode.NoBounce,
            value: ton("1"),
            dest: account,
        }),
    );
    funding.giveName(format("escrow-{}-{}-deploy", fixture.index, implementation));
    expect(funding).toHaveSuccessfulDeploy({ to: dest });

    val claimMessage = createMessage({
        bounce: BounceMode.NoBounce,
        value: ton("0.05"),
        dest,
        body: fixture.body as cell,
    });
    val trace = net.send(keeper, claimMessage);
    trace.giveName(format("escrow-{}-{}-settle", fixture.index, implementation));
    if (exit == 0) {
        expect(trace).toHaveSuccessfulTx<SettleEscrow>({ to: dest });
        val duplicate = net.send(keeper, claimMessage);
        duplicate.giveName(format("escrow-{}-{}-duplicate", fixture.index, implementation));
        expect(duplicate).toHaveFailedTx<SettleEscrow>({ to: dest, exitCode: EscrowError.Settled });
    } else {
        expect(trace).toHaveFailedTx<SettleEscrow>({ to: dest, exitCode: exit });
    }
}

get fun `test direct and Tonolith policy escrow settle the same signed claims`() {
    val keeper = testing.treasury("escrow-keeper").address;
    var fixture = parseCellFromHex(fs.readFile("build/fixtures.hex")!).beginParse();
    val strictRom = fixture.loadRef();
    val reviewedRom = fixture.loadRef();
    var next: cell? = fixture.loadRef();
    val strict = build("DirectStrictEscrow");
    val reviewed = build("DirectReviewedEscrow");
    val engine = build("PolicyEscrow");
    while (next != null) {
        val row = FixtureCase.fromCell(next!);
        testing.setNow(row.now);
        checkEscrow(
            strict,
            null,
            row,
            row.strictExit,
            keeper,
            0,
        );
        checkEscrow(
            engine,
            strictRom,
            row,
            row.strictExit,
            keeper,
            1,
        );
        checkEscrow(
            reviewed,
            null,
            row,
            row.reviewedExit,
            keeper,
            2,
        );
        checkEscrow(
            engine,
            reviewedRom,
            row,
            row.reviewedExit,
            keeper,
            3,
        );
        next = row.next;
    }
}
