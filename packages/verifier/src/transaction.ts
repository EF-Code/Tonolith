import { Address, beginCell, Dictionary, loadTransaction, storeStateInit, type Cell, type Message } from "@ton/core";
import type { RawMessageSnapshot, RawTransactionSnapshot, TransactionResources } from "./types.js";

/** Use the receipt's actual message cells, including their serialized headers. */
export function readTransactionMessageHashes(cell: Cell) {
  const messages = cell.refs[0]!.beginParse();
  const inbound = messages.loadMaybeRef();
  const outgoing = messages.loadDict(Dictionary.Keys.Uint(15), Dictionary.Values.Cell());
  messages.endParse();
  return {
    inbound: inbound?.hash().toString("hex"),
    outbound: [...outgoing].sort(([left], [right]) => left - right).map(([, message]) => message.hash().toString("hex")),
  };
}

/** Decode TON's ordinary transaction cell and bind it to the requested account. */
export function decodeTonTransaction(cell: Cell, address: string): RawTransactionSnapshot {
  const { transaction, description } = loadOrdinaryTransaction(cell);
  if (hex256(transaction.address) !== Address.parse(address).hash.toString("hex")) {
    throw new Error("transaction account differs from the requested address");
  }
  const compute = description.computePhase;
  const outbound = Array.from(transaction.outMessages, ([index, message]) => ({ index, message }))
    .sort((a, b) => a.index - b.index)
    .map(({ message }) => decodeMessage(message, "out"));
  if (outbound.length !== transaction.outMessagesCount) throw new Error("transaction outgoing message count is inconsistent");
  const inbound = transaction.inMessage;
  const init = transaction.oldStatus !== "active" && transaction.endStatus === "active" ? inbound?.init : undefined;
  return {
    hash: cell.hash().toString("hex"),
    lt: transaction.lt.toString(),
    prevTransactionHash: hex256(transaction.prevTransactionHash),
    prevTransactionLt: transaction.prevTransactionLt.toString(),
    success: !description.aborted && compute.type === "vm" && compute.success && description.actionPhase?.success !== false,
    ...(compute.type === "vm" ? { exitCode: compute.exitCode, gasUsed: compute.gasUsed.toString() } : {}),
    ...(inbound == null ? {} : { inbound: decodeMessage(inbound, "in") }),
    outbound,
    ...(init == null ? {} : { deploymentStateInitBoc: encodeCell(beginCell().store(storeStateInit(init)).endCell()) }),
    feesNano: transaction.totalFees.coins.toString(),
    transactionBoc: encodeCell(cell),
  };
}

/** Read resource use from TON's transaction phases. Amounts are in nanotons. */
export function readTonTransactionResources(cell: Cell): TransactionResources {
  const { transaction, description } = loadOrdinaryTransaction(cell);
  const compute = description.computePhase;
  const storage = description.storagePhase;
  const action = description.actionPhase;
  return {
    totalFeesNano: transaction.totalFees.coins,
    ...(compute.type === "vm" && { gasUsed: compute.gasUsed, computeFeesNano: compute.gasFees }),
    ...(storage != null && { storageFeesNano: storage.storageFeesCollected }),
    ...(action != null && {
      action: {
        totalActions: action.totalActions,
        skippedActions: action.skippedActions,
        messagesCreated: action.messagesCreated,
        messageBits: action.totalMessageSize.bits,
        messageCells: action.totalMessageSize.cells,
        ...(action.totalActionFees != null && { feesNano: action.totalActionFees }),
        ...(action.totalFwdFees != null && { forwardingFeesNano: action.totalFwdFees }),
      },
    }),
  };
}

function loadOrdinaryTransaction(cell: Cell) {
  const slice = cell.beginParse();
  const transaction = loadTransaction(slice);
  slice.endParse();
  const { description } = transaction;
  if (description.type !== "generic") throw new Error("expected an ordinary TON transaction");
  return { transaction, description };
}

function decodeMessage(message: Message, direction: RawMessageSnapshot["direction"]): RawMessageSnapshot {
  const info = message.info;
  const base = { direction, type: info.type, bodyBoc: encodeCell(message.body) };
  if (info.type === "internal") {
    return { ...base, source: info.src.toRawString(), destination: info.dest.toRawString(), valueNano: info.value.coins.toString(), bounced: info.bounced };
  }
  if (info.type === "external-in") return { ...base, destination: info.dest.toRawString() };
  return { ...base, source: info.src.toRawString() };
}

function encodeCell(cell: Cell): string {
  return cell.toBoc({ idx: false }).toString("base64");
}

function hex256(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}
