import "@acton/testing/expect"
import "@contracts/v2/peers"
import "@contracts/v2/queues"
import "@contracts/v2/routes"
import "@contracts/v2/types"

get fun `test v2 queue operations enforce logical bounds even with spare physical slots`() {
    val empty = v2EmptyQueuePage();
    val record = createEmptyCell();
    val page = v2AppendQueuePage(empty, record);
    // Use a surplus reference so the page cannot mask a missing root check.
    val zero = v2BuildQueueRoot(0, page, empty, empty, empty);
    val full = v2BuildQueueRoot(16, empty, empty, empty, empty);
    var caught = 0;
    try {
        val _result = v2AppendQueueRoot(full, record);
    } catch (e) {
        expect(e).toEqual(165);
        caught += 1;
    }
    try {
        val _result = v2RecordAt(zero, 0);
    } catch (e) {
        expect(e).toEqual(166);
        caught += 1;
    }
    try {
        val _result = v2ReplaceQueuePageRecord(page, 1, record);
    } catch (e) {
        expect(e).toEqual(166);
        caught += 1;
    }
    try {
        val _result = v2ReplaceRecordAt(zero, 0, record);
    } catch (e) {
        expect(e).toEqual(166);
        caught += 1;
    }
    try {
        val _result = v2RemoveRecordAt(zero, 0);
    } catch (e) {
        expect(e).toEqual(166);
        caught += 1;
    }
    expect(caught).toEqual(5);
}

get fun `test v2 recursive searches stop at capacity even with an invalid caller count`() {
    val root = v2EmptyQueueRootForMutation();
    val record = V2InputRecord {
        domain: DOMAIN_INPUT_V2,
        outputId: 0,
        sourceCoreId: 0,
        destinationCoreId: 1,
        sourceEpoch: 0,
        destinationEpoch: 1,
        sourcePort: 1,
        destinationPort: 0,
        sequence: 0,
        value: 1,
        sourceInstructionCount: 1,
        sourceStateHash: 0,
        consumed: 0,
    };
    expect(v2InputBefore(record, record)).toEqual(false);
    expect(v2FindPeerFrom(root, 0, 16, 17)).toEqual(null);
    expect(v2FindRouteFrom(root, 0, 0, 16, 17)).toEqual(null);
    expect(v2InputInsertionIndex(root, record, 16, 17)).toEqual(17);
    expect(v2FindInputFrom(root, 0, 0, 16, 17).found).toEqual(0);
    expect(v2FindRecordByIdFrom(root, 0, 16, 17).found).toEqual(0);
    expect(
        v2FindInputSlotFrom(
            root,
            0,
            0,
            0,
            16,
            17,
        ).found,
    ).toEqual(0);
}
