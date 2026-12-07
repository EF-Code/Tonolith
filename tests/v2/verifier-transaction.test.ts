import assert from "node:assert/strict";
import test from "node:test";
import { Address, beginCell, Cell, Dictionary, storeMessage, storeTransaction, type Message, type Transaction } from "@ton/core";
import { buildArtifact } from "../../packages/artifact/src/manifest.js";
import { buildV2StateInitFromArtifact } from "../../packages/sdk/src/stateinit.js";
import { createTestnetHistorySource, decodeTonTransaction, verifyRunFromSources, type RawChainSnapshot } from "../../packages/verifier/src/index.js";
import { runCli } from "../../tools/tonolith-v2.js";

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

test("testnet sources independently anchor paginated raw receipts to the account head", async () => {
  const genesis = makeTransaction();
  const latest = makeTransaction({
    lt: 23n, prevTransactionLt: 12n, prevTransactionHash: BigInt(`0x${genesis.hash().toString("hex")}`),
    oldStatus: "active", inMessage: credit,
  });
  const encoded = (cell: Cell, format: BufferEncoding) => cell.toBoc({ idx: format === "hex" }).toString(format);
  for (const provider of ["toncenter", "tonapi"] as const) {
    const isToncenter = provider === "toncenter";
    const format = isToncenter ? "base64" : "hex";
    const genesisId = { hash: genesis.hash().toString(format), lt: "12" };
    const latestId = { hash: latest.hash().toString(format), lt: "23" };
    const account = { code: encoded(code, format), data: encoded(deployment.data, format), balance: "200" };
    const calls: string[] = [];
    const mockedFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get(isToncenter ? "X-API-Key" : "Authorization"), isToncenter ? "test-key" : "Bearer test-key");
      if (isToncenter) assert.equal(url.searchParams.get("address"), address);
      calls.push(url.pathname);
      if (!url.pathname.endsWith(isToncenter ? "/getTransactions" : "/transactions")) {
        return Response.json(isToncenter
          ? { ok: true, result: { ...account, state: "active", last_transaction_id: latestId } }
          : { ...account, status: "active", last_transaction_hash: latestId.hash, last_transaction_lt: Number(latestId.lt) });
      }
      const firstPage = calls.length === 2;
      const cell = firstPage ? latest : genesis;
      const txId = firstPage ? latestId : genesisId;
      if (isToncenter) {
        assert.equal(url.searchParams.get("lt"), txId.lt);
        assert.equal(url.searchParams.get("hash"), txId.hash);
        return Response.json({ ok: true, result: [{ transaction_id: txId, data: encoded(cell, format) }] });
      }
      assert.equal(url.searchParams.get("before_lt"), firstPage ? "24" : "13");
      return Response.json({ transactions: [{ ...txId, raw: encoded(cell, format) }] });
    };
    const source = createTestnetHistorySource(provider, { fetch: mockedFetch, apiKey: "test-key" });
    const snapshot = await source.fetchSnapshot(address);
    assert.equal(snapshot.source, `${provider}-testnet`);
    assert.equal(snapshot.transactionEvidence, "ton-boc");
    assert.deepEqual(snapshot.account.lastTransaction, { hash: latest.hash().toString("hex"), lt: "23" });
    assert.equal(snapshot.account.codeBoc, encode(code));
    assert.equal(snapshot.account.stateInitBoc, encode(deployment.stateInitCell));
    assert.deepEqual(snapshot.transactions.map((transaction) => transaction.hash), [genesis, latest].map((cell) => cell.hash().toString("hex")));
    assert.equal(calls.length, 3);
    assert.match(calls[0]!, isToncenter ? /getAddressInformation$/ : /v2\/blockchain\/accounts\//);
  }
});

test("capture refuses inactive accounts, imprecise numbers, and gaps or mismatches in raw history", async () => {
  const cell = makeTransaction();
  const hex = (value: Cell) => value.toBoc().toString("hex");
  const hash = cell.hash().toString("hex");
  const active = { status: "active", code: hex(code), data: hex(deployment.data), balance: 200, last_transaction_hash: hash, last_transaction_lt: 12 };
  const attempt = (account: unknown, page: unknown) => {
    const source = createTestnetHistorySource("tonapi", { fetch: async (input) =>
      Response.json(String(input).includes("/transactions") ? page : account) });
    return source.fetchSnapshot(address);
  };
  await assert.rejects(attempt({ ...active, status: "uninit" }, {}), /account is not active/);
  await assert.rejects(attempt({ ...active, last_transaction_lt: Number.MAX_SAFE_INTEGER + 1 }, {}), /imprecise unsigned integer/);
  await assert.rejects(attempt(active, { transactions: [] }), /history is missing/);
  await assert.rejects(attempt(active, { transactions: [{ lt: 13, hash, raw: hex(cell) }] }), /outside the anchored history/);
  await assert.rejects(attempt({ ...active, last_transaction_hash: "a" }, {}), /invalid hex data/);
  await assert.rejects(createTestnetHistorySource("toncenter", { fetch: async () => Response.json({ ok: false }) }).fetchSnapshot(address),
    /unsuccessful response/);
  await assert.rejects(createTestnetHistorySource("toncenter", { fetch: async () => new Response(null, { status: 429 }) }).fetchSnapshot(address),
    /HTTP 429/);
  assert.equal(await runCli(["capture-testnet", address, "--provider", "unsupported"], { stdout: () => {}, stderr: () => {} }), 2);
});
