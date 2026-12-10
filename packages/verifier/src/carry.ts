import { Cell } from "@ton/core";
import { decodeV2Event, type V2Message } from "../../abi/src/messages.js";
import type { buildV2CarryDeployment } from "../../sdk/src/carry.js";
import { readTonTransactionResources, readTransactionMessageHashes } from "./transaction.js";
import type { RawChainSnapshot, RawTransactionSnapshot } from "./types.js";
import { parseMessageBody, verifyRunFromSources } from "./verify.js";

type CarryPlan = ReturnType<typeof buildV2CarryDeployment>;

/** Replay each TON account history and match peer messages by their exact cell hashes. */
export async function verifyV2CarryHistory(
  plan: CarryPlan,
  network: "testnet" | "local-validator",
  evidence: readonly (readonly RawChainSnapshot[])[],
) {
  if (evidence.length !== plan.cores.length) throw new Error("carry evidence needs one history per core");
  const cores = await Promise.all(plan.cores.map(async (core, index) => {
    const address = core.bootstrap.address.toRawString();
    const sources = evidence[index]!.map((snapshot) => ({ id: snapshot.source, fetchSnapshot: async () => snapshot }));
    return verifyRunFromSources(address, {
      ...core.artifact.manifest,
      address, network, codeHash: core.runtime.codeHash, dataHash: core.runtime.dataHash,
      bootstrapCodeHash: core.bootstrap.stateInit.code!.hash().toString("hex"),
      stateInitHash: core.bootstrap.stateInitCell.hash().toString("hex"),
    }, sources, { initialState: core.runtime.initialState, rom: core.artifact.assembly.words });
  }));
  const [low, high] = cores;
  if (low?.overall !== "verified" || high?.overall !== "verified") {
    return { verified: false as const, network, runId: plan.runId, cores };
  }
  const [lowHistory, highHistory] = evidence.map((sources) => sources[0]!.transactions.map(readReceipt));
  const inputLinks = comparePeerMessages(lowHistory!, highHistory!, "deliverInput");
  const acknowledgementLinks = comparePeerMessages(highHistory!, lowHistory!, "inputAccepted");
  const uniqueOutputs = new Map<string, number>();
  for (const link of inputLinks) {
    if (link.message.kind === "deliverInput") uniqueOutputs.set(link.message.outputId, link.message.value);
  }
  const carryOutputs = highHistory!.flatMap(({ transaction }) => transaction.outbound.flatMap((message) => {
    if (message.type !== "external-out" || message.bodyBoc === undefined) return [];
    try {
      const event = decodeV2Event(Cell.fromBase64(message.bodyBoc));
      return event.kind === "legacyOutputCommitted" ? [event.value] : [];
    } catch {
      return [];
    }
  }));
  const values = [...uniqueOutputs.values()];
  if (low.finalStatus !== 3 || high.finalStatus !== 3 || inputLinks.length !== 3 || acknowledgementLinks.length !== 3 ||
    high.duplicateDeliveries !== 1 || values.length !== 2 || values[0] !== 0 || values[1] !== 1 ||
    carryOutputs.length !== 1 || carryOutputs[0] !== 1) {
    throw new Error("the verified receipts do not establish the expected carry and one idempotent duplicate");
  }
  const [original, repeated] = inputLinks;
  const before = acknowledgementLinks.find((link) => link.source === original!.destination)?.message;
  const after = acknowledgementLinks.find((link) => link.source === repeated!.destination)?.message;
  if (before?.kind !== "inputAccepted" || after?.kind !== "inputAccepted" ||
    before.outputId !== after.outputId || before.destinationStateHash !== after.destinationStateHash) {
    throw new Error("the duplicate acknowledgement must preserve the state hash from the first delivery");
  }
  return {
    verified: true as const, network, runId: plan.runId, cores, inputLinks, acknowledgementLinks, carryOutputs,
    duplicate: {
      originalTransaction: original!.destination, repeatedTransaction: repeated!.destination,
      outputId: before.outputId, beforeStateHash: before.destinationStateHash, afterStateHash: after.destinationStateHash,
    },
    fees: [lowHistory!, highHistory!].map((history) => history.map(({ transaction, fees }) => ({
      hash: transaction.hash, lt: transaction.lt, ...fees,
    }))),
  };
}

function readReceipt(transaction: RawTransactionSnapshot) {
  if (transaction.transactionBoc === undefined) throw new Error("carry receipts require raw transaction BOCs");
  const cell = Cell.fromBase64(transaction.transactionBoc);
  return { transaction, messages: readTransactionMessageHashes(cell), fees: readTonTransactionResources(cell) };
}

function comparePeerMessages(
  sender: readonly ReturnType<typeof readReceipt>[],
  destination: readonly ReturnType<typeof readReceipt>[],
  kind: V2Message["kind"],
) {
  const sent = new Map<string, string>();
  for (const { transaction, messages } of sender) {
    for (const [index, message] of transaction.outbound.entries()) {
      if (parseMessageBody(message).message?.kind === kind) {
        const hash = messages.outbound[index]!;
        if (sent.has(hash)) throw new Error(`duplicate outgoing message cell ${hash}`);
        sent.set(hash, transaction.hash);
      }
    }
  }
  const links = destination.flatMap(({ transaction, messages }) => {
    if (transaction.inbound === undefined) return [];
    const message = parseMessageBody(transaction.inbound).message;
    if (message?.kind !== kind) return [];
    const hash = messages.inbound!;
    const source = sent.get(hash);
    if (source === undefined || !transaction.success) throw new Error(`unmatched or failed ${kind} receipt ${transaction.hash}`);
    sent.delete(hash);
    return [{ message, hash, source, destination: transaction.hash }];
  });
  if (sent.size !== 0) throw new Error(`missing destination receipts for ${kind}`);
  return links;
}
