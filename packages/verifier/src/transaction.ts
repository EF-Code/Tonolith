import { Address, beginCell, loadTransaction, storeStateInit, type Cell, type Message } from "@ton/core";
import type { RawMessageSnapshot, RawTransactionSnapshot } from "./types.js";

/** Decode TON's ordinary transaction cell and bind it to the requested account. */
export function decodeTonTransaction(cell: Cell, address: string): RawTransactionSnapshot {
  const slice = cell.beginParse();
  const transaction = loadTransaction(slice);
  slice.endParse();
  if (hex256(transaction.address) !== Address.parse(address).hash.toString("hex")) {
    throw new Error("transaction account differs from the requested address");
  }
  const { description } = transaction;
  if (description.type !== "generic") throw new Error("expected an ordinary TON transaction");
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
