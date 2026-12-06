import "types"

fun v2QueueCount(root: cell): int {
    val count = root.beginParse().loadUint(5);
    if (count > 16) {
        throw ErrorsV2.InvalidStorage;
    }
    return count;
}

fun v2QueuePageCount(page: cell): int {
    return page.beginParse().loadUint(3);
}

fun v2EmptyQueuePage(): cell {
    return beginCell().storeUint(0, 3).endCell();
}

fun v2AppendQueuePage(page: cell, record: cell): cell {
    var slice = page.beginParse();
    val count = slice.loadUint(3);
    assert (count < 4) throw ErrorsV2.QueueFull;
    var builder = beginCell().storeUint(count + 1, 3);
    if (count > 0) {
        builder.storeRef(slice.loadRef());
    }
    if (count > 1) {
        builder.storeRef(slice.loadRef());
    }
    if (count > 2) {
        builder.storeRef(slice.loadRef());
    }
    builder.storeRef(record);
    return builder.endCell();
}

fun v2BuildQueueRoot(count: int, page0: cell, page1: cell, page2: cell, page3: cell): cell {
    return beginCell()
        .storeUint(count, 5)
        .storeRef(page0)
        .storeRef(page1)
        .storeRef(page2)
        .storeRef(page3)
        .endCell();
}

fun v2AppendQueueRoot(root: cell, record: cell): cell {
    var slice = root.beginParse();
    val count = slice.loadUint(5);
    assert (count < 16) throw ErrorsV2.QueueFull;
    val page0 = slice.loadRef();
    val page1 = slice.loadRef();
    val page2 = slice.loadRef();
    val page3 = slice.loadRef();
    val pageIndex = count >> 2;
    if (pageIndex == 0) {
        return v2BuildQueueRoot(count + 1, v2AppendQueuePage(page0, record), page1, page2, page3);
    }
    if (pageIndex == 1) {
        return v2BuildQueueRoot(count + 1, page0, v2AppendQueuePage(page1, record), page2, page3);
    }
    if (pageIndex == 2) {
        return v2BuildQueueRoot(count + 1, page0, page1, v2AppendQueuePage(page2, record), page3);
    }
    return v2BuildQueueRoot(count + 1, page0, page1, page2, v2AppendQueuePage(page3, record));
}

fun v2RecordAt(root: cell, index: int): cell {
    var rootSlice = root.beginParse();
    val count = rootSlice.loadUint(5);
    assert (index >= 0 && index < count) throw ErrorsV2.NotFound;
    val page0 = rootSlice.loadRef();
    val page1 = rootSlice.loadRef();
    val page2 = rootSlice.loadRef();
    val page3 = rootSlice.loadRef();
    val pageIndex = index >> 2;
    val offset = index & 3;
    var page = page0;
    if (pageIndex == 1) {
        page = page1;
    }
    if (pageIndex == 2) {
        page = page2;
    }
    if (pageIndex == 3) {
        page = page3;
    }
    var pageSlice = page.beginParse();
    val pageCount = pageSlice.loadUint(3);
    assert (offset >= 0 && offset < pageCount) throw ErrorsV2.NotFound;
    if (offset == 0) {
        return pageSlice.loadRef();
    }
    pageSlice.loadRef();
    if (offset == 1) {
        return pageSlice.loadRef();
    }
    pageSlice.loadRef();
    if (offset == 2) {
        return pageSlice.loadRef();
    }
    pageSlice.loadRef();
    return pageSlice.loadRef();
}

fun v2ReplaceQueuePageRecord(page: cell, offset: int, record: cell): cell {
    var slice = page.beginParse();
    val count = slice.loadUint(3);
    assert (offset >= 0 && offset < count) throw ErrorsV2.NotFound;
    val original0 = slice.loadRef();
    var builder = beginCell().storeUint(count, 3).storeRef(offset == 0 ? record : original0);
    if (count > 1) {
        val original1 = slice.loadRef();
        builder.storeRef(offset == 1 ? record : original1);
    }
    if (count > 2) {
        val original2 = slice.loadRef();
        builder.storeRef(offset == 2 ? record : original2);
    }
    if (count > 3) {
        val original3 = slice.loadRef();
        builder.storeRef(offset == 3 ? record : original3);
    }
    return builder.endCell();
}

fun v2ReplaceRecordAt(root: cell, index: int, record: cell): cell {
    var rootSlice = root.beginParse();
    val count = rootSlice.loadUint(5);
    assert (index >= 0 && index < count) throw ErrorsV2.NotFound;
    val page0 = rootSlice.loadRef();
    val page1 = rootSlice.loadRef();
    val page2 = rootSlice.loadRef();
    val page3 = rootSlice.loadRef();
    val pageIndex = index >> 2;
    val offset = index & 3;
    if (pageIndex == 0) {
        return v2BuildQueueRoot(
            count,
            v2ReplaceQueuePageRecord(page0, offset, record),
            page1,
            page2,
            page3,
        );
    }
    if (pageIndex == 1) {
        return v2BuildQueueRoot(
            count,
            page0,
            v2ReplaceQueuePageRecord(page1, offset, record),
            page2,
            page3,
        );
    }
    if (pageIndex == 2) {
        return v2BuildQueueRoot(
            count,
            page0,
            page1,
            v2ReplaceQueuePageRecord(page2, offset, record),
            page3,
        );
    }
    return v2BuildQueueRoot(
        count,
        page0,
        page1,
        page2,
        v2ReplaceQueuePageRecord(page3, offset, record),
    );
}

fun v2OutputAt(root: cell, index: int): V2OutputRecord {
    return (v2RecordAt(root, index) as Cell<V2OutputRecord>).load();
}

fun v2InputAt(root: cell, index: int): V2InputRecord {
    return (v2RecordAt(root, index) as Cell<V2InputRecord>).load();
}

fun v2DiscardClosedInputs(root: cell, epoch: uint64): cell {
    val count = v2QueueCount(root);
    var index = 0;
    // Inbox insertion sorts by destination epoch, so expired records form a prefix.
    while (index < count && v2InputAt(root, index).destinationEpoch < epoch) {
        index += 1;
    }
    if (index == 0) {
        return root;
    }
    var retained = v2EmptyQueueRootForMutation();
    while (index < count) {
        retained = v2AppendQueueRoot(retained, v2RecordAt(root, index));
        index += 1;
    }
    return retained;
}

fun v2FindInput(root: cell, epoch: uint64, port: int): V2InputCursor {
    val count = v2QueueCount(root);
    return v2FindInputFrom(root, epoch, port, 0, count);
}

fun v2InputBefore(left: V2InputRecord, right: V2InputRecord): bool {
    if (left.destinationEpoch != right.destinationEpoch) {
        return left.destinationEpoch < right.destinationEpoch;
    }
    if (left.destinationPort != right.destinationPort) {
        return left.destinationPort < right.destinationPort;
    }
    return left.sequence < right.sequence;
}

fun v2InputInsertionIndex(root: cell, record: V2InputRecord, index: int, count: int): int {
    if (index >= count || index >= 16) {
        return count;
    }
    val current = v2InputAt(root, index);
    if (v2InputBefore(record, current)) {
        return index;
    }
    return v2InputInsertionIndex(root, record, index + 1, count);
}

fun v2InsertInputRecordFrom(
    root: cell,
    record: cell,
    insertionIndex: int,
    sourceIndex: int,
    count: int,
    result: cell,
): cell {
    if (sourceIndex == insertionIndex) {
        val withInserted = v2AppendQueueRoot(result, record);
        if (sourceIndex >= count) {
            return withInserted;
        }
        return v2InsertInputRecordFrom(
            root,
            record,
            insertionIndex,
            sourceIndex + 1,
            count,
            v2AppendQueueRoot(withInserted, v2RecordAt(root, sourceIndex)),
        );
    }
    if (sourceIndex >= count) {
        return result;
    }
    return v2InsertInputRecordFrom(
        root,
        record,
        insertionIndex,
        sourceIndex + 1,
        count,
        v2AppendQueueRoot(result, v2RecordAt(root, sourceIndex)),
    );
}

fun v2InsertInputRecord(root: cell, record: cell): cell {
    val count = v2QueueCount(root);
    val typedRecord = (record as Cell<V2InputRecord>).load();
    val insertionIndex = v2InputInsertionIndex(root, typedRecord, 0, count);
    return v2InsertInputRecordFrom(
        root,
        record,
        insertionIndex,
        0,
        count,
        v2EmptyQueueRootForMutation(),
    );
}

fun v2FindInputFrom(root: cell, epoch: uint64, port: int, index: int, count: int): V2InputCursor {
    if (index >= count || index >= 16) {
        return V2InputCursor {
            found: 0,
            index: 0,
            value: 0,
        };
    }
    val input = v2InputAt(root, index);
    if (input.destinationEpoch == epoch && input.destinationPort == port && input.consumed == 0) {
        return V2InputCursor {
            found: 1,
            index: index as uint8,
            value: input.value,
        };
    }
    return v2FindInputFrom(root, epoch, port, index + 1, count);
}

fun v2FindRecordById(root: cell, outputId: uint256): V2RecordCursor {
    return v2FindRecordByIdFrom(root, outputId, 0, v2QueueCount(root));
}

fun v2FindRecordByIdFrom(root: cell, outputId: uint256, index: int, count: int): V2RecordCursor {
    if (index >= count || index >= 16) {
        return V2RecordCursor {
            found: 0,
            index: 0,
        };
    }
    var record = v2RecordAt(root, index).beginParse();
    record.loadUint(32);
    val candidate = record.loadUint(256);
    if (candidate == outputId) {
        return V2RecordCursor {
            found: 1,
            index: index as uint8,
        };
    }
    return v2FindRecordByIdFrom(root, outputId, index + 1, count);
}

fun v2FindInputSlot(root: cell, epoch: uint64, port: int, sequence: uint8): V2RecordCursor {
    return v2FindInputSlotFrom(
        root,
        epoch,
        port,
        sequence,
        0,
        v2QueueCount(root),
    );
}

fun v2FindInputSlotFrom(
    root: cell,
    epoch: uint64,
    port: int,
    sequence: uint8,
    index: int,
    count: int,
): V2RecordCursor {
    if (index >= count || index >= 16) {
        return V2RecordCursor {
            found: 0,
            index: 0,
        };
    }
    val input = v2InputAt(root, index);
    if (
        input.destinationEpoch == epoch && input.destinationPort == port &&
        input.sequence == sequence
    ) {
        return V2RecordCursor {
            found: 1,
            index: index as uint8,
        };
    }
    return v2FindInputSlotFrom(
        root,
        epoch,
        port,
        sequence,
        index + 1,
        count,
    );
}

fun v2EmptyQueueRootForMutation(): cell {
    val page = beginCell().storeUint(0, 3).endCell();
    return beginCell()
        .storeUint(0, 5)
        .storeRef(page)
        .storeRef(page)
        .storeRef(page)
        .storeRef(page)
        .endCell();
}

fun v2RemoveRecordAt(root: cell, index: int): cell {
    val count = v2QueueCount(root);
    assert (index >= 0 && index < count) throw ErrorsV2.NotFound;
    return v2RemoveRecordAtFrom(
        root,
        index,
        0,
        count,
        v2EmptyQueueRootForMutation(),
    );
}

fun v2RemoveRecordAtFrom(
    root: cell,
    skippedIndex: int,
    sourceIndex: int,
    count: int,
    result: cell,
): cell {
    if (sourceIndex >= count) {
        return result;
    }
    if (sourceIndex == skippedIndex) {
        return v2RemoveRecordAtFrom(root, skippedIndex, sourceIndex + 1, count, result);
    }
    return v2RemoveRecordAtFrom(
        root,
        skippedIndex,
        sourceIndex + 1,
        count,
        v2AppendQueueRoot(result, v2RecordAt(root, sourceIndex)),
    );
}
