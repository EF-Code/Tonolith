import assert from "node:assert/strict";
import test from "node:test";
import { Address, beginCell, Cell, Dictionary, storeMessage, storeTransaction, type Message, type Transaction } from "@ton/core";
import { buildArtifact } from "../../packages/artifact/src/manifest.js";
import { buildV2StateInitFromArtifact } from "../../packages/sdk/src/stateinit.js";
import { decodeTonTransaction, verifyRunFromSources, type RawChainSnapshot } from "../../packages/verifier/src/index.js";

const code = beginCell().storeBit(true).endCell();
const artifact = buildArtifact("NOP\n", { name: "transaction-fixture" });
const deployment = buildV2StateInitFromArtifact(code, artifact);
const owner = new Address(0, Buffer.alloc(32, 1));
const address = deployment.address.toRawString();
const outbound: Message = { info: { type: "external-out", src: deployment.address, createdLt: 12n, createdAt: 123 }, body: code };
const deployMessage: Message = {
  info: { type: "external-in", dest: deployment.address, importFee: 0n },
  body: Cell.EMPTY,
  init: deployment.stateInit,
};
const credit: Message = {
  info: { type: "internal", src: owner, dest: deployment.address, value: { coins: 200n },
    ihrDisabled: true, ihrFee: 0n, forwardFee: 0n, bounce: true, bounced: false, createdLt: 1n, createdAt: 123 },
  body: code,
};

function makeTransaction(overrides: Partial<Transaction> = {}): Cell {
  // storeTransaction serializes the dictionary with its configured value codec.
  const outMessages = Dictionary.empty<number, Message>(Dictionary.Keys.Uint(15), {
    serialize(message, builder) { builder.storeRef(beginCell().store(storeMessage(message)).endCell()); },
    parse() { throw new Error("test dictionary is write-only"); },
  });
  outMessages.set(0, outbound);
  return beginCell().store(storeTransaction({
    address: BigInt(`0x${deployment.address.hash.toString("hex")}`),
    lt: 12n, prevTransactionHash: 0n, prevTransactionLt: 0n, now: 123,
    oldStatus: "uninitialized", endStatus: "active", inMessage: deployMessage, outMessagesCount: 1, outMessages,
    totalFees: { coins: 3n }, stateUpdate: { oldHash: Buffer.alloc(32), newHash: Buffer.alloc(32, 2) },
    description: {
      type: "generic", creditFirst: false, aborted: false, destroyed: false,
      computePhase: { type: "vm", success: true, messageStateUsed: true, accountActivated: true, gasFees: 1n, gasUsed: 2n,
        gasLimit: 10n, mode: 0, exitCode: 0, vmSteps: 1, vmInitStateHash: 0n, vmFinalStateHash: 0n },
    },
    raw: Cell.EMPTY, hash: () => Cell.EMPTY.hash(),
    ...overrides,
  })).endCell();
}

const encode = (cell: Cell) => cell.toBoc({ idx: false }).toString("base64");

test("decodes transaction identity, amounts, bodies, status and StateInit directly from the BOC", () => {
  const cell = makeTransaction();
  const raw = decodeTonTransaction(cell, address);
  assert.equal(raw.hash, cell.hash().toString("hex"));
  assert.equal(raw.lt, "12");
  assert.equal(raw.prevTransactionLt, "0");
  assert.equal(raw.prevTransactionHash, "0".repeat(64));
  assert.equal(raw.success, true);
  assert.equal(raw.feesNano, "3");
  assert.equal(raw.gasUsed, "2");
  assert.equal(raw.exitCode, 0);
  assert.equal(raw.deploymentStateInitBoc, encode(deployment.stateInitCell));
  assert.deepEqual(raw.inbound, { direction: "in", type: "external-in", destination: address, bodyBoc: encode(Cell.EMPTY) });
  assert.deepEqual(raw.outbound, [{ direction: "out", type: "external-out", source: address, bodyBoc: encode(code) }]);
  assert.throws(() => decodeTonTransaction(cell, owner.toRawString()), /transaction account differs/);
  assert.throws(() => decodeTonTransaction(makeTransaction({ outMessagesCount: 2 }), address), /outgoing message count/);

  const skipped = decodeTonTransaction(makeTransaction({
    oldStatus: "active", inMessage: credit,
    description: { type: "generic", creditFirst: true, aborted: true, destroyed: false, computePhase: { type: "skipped", reason: "no-gas" } },
  }), address);
  assert.equal(skipped.success, false);
  assert.equal(skipped.exitCode, undefined);
  assert.equal(skipped.deploymentStateInitBoc, undefined);
  assert.deepEqual(skipped.inbound, { direction: "in", type: "internal", source: owner.toRawString(), destination: address,
    valueNano: "200", bounced: false, bodyBoc: encode(code) });
});

test("raw history verifies deployment provenance and rejects fabricated normalized fields", async () => {
  const raw = decodeTonTransaction(makeTransaction(), address);
  const snapshot: RawChainSnapshot = {
    source: "a", network: "testnet", transactions: [raw],
    account: { address, codeBoc: encode(code), dataBoc: encode(deployment.data), stateInitBoc: encode(deployment.stateInitCell),
      lastTransaction: { hash: raw.hash, lt: raw.lt } },
  };
  const expectations = { ...artifact.manifest, ...deployment, address, network: "testnet" };
  const check = (value: RawChainSnapshot) => verifyRunFromSources(address, expectations, [
    { id: "a", fetchSnapshot: async () => value },
    { id: "b", fetchSnapshot: async () => ({ ...value, source: "b" }) },
  ], { initialState: deployment.initialState, rom: artifact.assembly.words });
  const report = await check(snapshot);
  assert.equal(report.overall, "verified", report.errors.join("\n"));
  assert.equal(report.deployment?.transactionHash, raw.hash);
  assert.equal(report.deployment?.transactionLt, raw.lt);

  const tampered = await check({ ...snapshot, transactions: [{ ...raw, success: false, prevTransactionLt: "1" }] });
  assert.equal(tampered.overall, "failed");
  assert.match(tampered.errors.join("\n"), /does not start at the account's first transaction/);
  assert.match(tampered.errors.join("\n"), /successful deployment StateInit/);
  assert.match(tampered.errors.join("\n"), /decoded transaction differs/);
});
