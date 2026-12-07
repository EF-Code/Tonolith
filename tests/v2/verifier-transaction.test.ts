import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Address, beginCell, Cell, Dictionary, storeMessage, storeTransaction, type Message, type Transaction } from "@ton/core";
import { encodeAdvanceV2, encodeBatchAdvancedV2, encodeLegacyOutputCommittedV2 } from "../../packages/abi/src/messages.js";
import { buildArtifact } from "../../packages/artifact/src/manifest.js";
import { batchCommitment, coreStateCell } from "../../packages/emulator/src/commitments.js";
import { advance } from "../../packages/emulator/src/executor.js";
import { MESSAGE_PREFIX, STOP_REASON } from "../../packages/isa/src/constants.js";
import { buildV2StateInitFromArtifact } from "../../packages/sdk/src/stateinit.js";
import { decodeTrace } from "../../packages/trace/src/schema.js";
import { countDataCells, createTestnetHistorySource, decodeTonTransaction, readTonTransactionResources, verifyRunFromSources, type RawChainSnapshot } from "../../packages/verifier/src/index.js";
import { runCli } from "../../tools/tonolith-v2.js";

const code = beginCell().storeBit(true).endCell();
const artifact = buildArtifact("OUT\nHALT\n", { name: "transaction-fixture" });
const deployment = buildV2StateInitFromArtifact(code, artifact);
const owner = new Address(0, Buffer.alloc(32, 1));
const address = deployment.address.toRawString();
const outbound: Message = { info: { type: "external-out", src: deployment.address, createdLt: 12n, createdAt: 123 }, body: code };
const deployMessage: Message = {
  info: { type: "external-in", dest: deployment.address, importFee: 0n },
  body: Cell.EMPTY,
  init: deployment.stateInit,
};
const credit = {
  info: { type: "internal", src: owner, dest: deployment.address, value: { coins: 200n },
    ihrDisabled: true, ihrFee: 0n, forwardFee: 0n, bounce: true, bounced: false, createdLt: 1n, createdAt: 123 },
  body: code,
} satisfies Message;

function makeTransaction(overrides: Partial<Transaction> = {}, messages: readonly Message[] = [outbound]): Cell {
  // storeTransaction serializes the dictionary with its configured value codec.
  const outMessages = Dictionary.empty<number, Message>(Dictionary.Keys.Uint(15), {
    serialize(message, builder) { builder.storeRef(beginCell().store(storeMessage(message)).endCell()); },
    parse() { throw new Error("test dictionary is write-only"); },
  });
  for (const [index, message] of messages.entries()) outMessages.set(index, message);
  return beginCell().store(storeTransaction({
    address: BigInt(`0x${deployment.address.hash.toString("hex")}`),
    lt: 12n, prevTransactionHash: 0n, prevTransactionLt: 0n, now: 123,
    oldStatus: "uninitialized", endStatus: "active", inMessage: deployMessage, outMessagesCount: messages.length, outMessages,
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

test("decodes receipt resources from compute, storage, and action phases", () => {
  const description = {
    type: "generic" as const, creditFirst: false, aborted: false, destroyed: false,
    computePhase: { type: "vm" as const, success: true, messageStateUsed: false, accountActivated: false,
      gasFees: 5n, gasUsed: 100n, gasLimit: 1000n, mode: 0, exitCode: 0, vmSteps: 1, vmInitStateHash: 0n, vmFinalStateHash: 0n },
    storagePhase: { storageFeesCollected: 2n, statusChange: "unchanged" as const },
    actionPhase: { success: true, valid: true, noFunds: false, statusChange: "unchanged" as const,
      totalFwdFees: 11n, totalActionFees: 3n, resultCode: 0, totalActions: 4, specActions: 1, skippedActions: 1,
      messagesCreated: 1, actionListHash: 0n, totalMessageSize: { bits: 400n, cells: 2n } },
  };
  const cell = makeTransaction({ description, totalFees: { coins: 10n } });
  const expected = { totalFeesNano: 10n, gasUsed: 100n, computeFeesNano: 5n, storageFeesNano: 2n,
    action: { totalActions: 4, skippedActions: 1, messagesCreated: 1, messageBits: 400n, messageCells: 2n,
      feesNano: 3n, forwardingFeesNano: 11n } };
  assert.deepEqual(readTonTransactionResources(cell), expected);
  const optionalFees = makeTransaction({ description: { ...description,
    actionPhase: { ...description.actionPhase, totalFwdFees: undefined, totalActionFees: undefined } } });
  assert.deepEqual(readTonTransactionResources(optionalFees).action,
    { totalActions: 4, skippedActions: 1, messagesCreated: 1, messageBits: 400n, messageCells: 2n });
  assert.deepEqual(readTonTransactionResources(makeTransaction({
    description: { ...description, storagePhase: undefined, actionPhase: undefined, computePhase: { type: "skipped", reason: "no-gas" } },
  })), { totalFeesNano: 3n });

  const child = beginCell().storeBit(true).endCell();
  const parent = beginCell().storeBit(false).storeRef(code).storeRef(child).endCell();
  assert.deepEqual(countDataCells(parent), { cells: 2, bits: 2 });
});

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

function replayableBatch() {
  const initial = deployment.initialState;
  const request = { queryId: 1n, runId: artifact.manifest.runId, expectedAdvanceCount: 0n,
    expectedStateHash: deployment.initialStateHash, maxInstructions: 1, maxOutputs: 1 };
  const result = advance(initial, { rom: artifact.assembly.words }, request);
  assert.equal(result.stopReason, STOP_REASON.outputEventLimit);
  const fields = {
    previousStateHash: result.previousStateHash, nextStateHash: result.nextStateHash, startInstructionCount: 0n,
    endInstructionCount: 1n, stepsExecuted: 1, outputsProduced: 1, stopReason: STOP_REASON.requestLimit,
  };
  const event = { ...fields, queryId: request.queryId, runId: request.runId, coreId: initial.config.coreId,
    advanceCount: 1n, epoch: 0n, finalPc: result.state.pc, finalStatus: result.state.status,
    batchCommitment: batchCommitment({ ...fields, traceCommitment: result.traceCommitment }) };
  const output: Message = { ...outbound, body: encodeLegacyOutputCommittedV2({
    ...result.legacyOutputs[0]!, queryId: request.queryId, runId: request.runId, coreId: initial.config.coreId,
  }) };
  const batch: Message = { ...outbound, body: encodeBatchAdvancedV2(event) };
  const [identity, , rom, network] = deployment.data.refs;
  const finalData = beginCell().storeBits(deployment.data.bits)
    .storeRef(identity!).storeRef(coreStateCell(result.state)).storeRef(rom!).storeRef(network!).endCell();
  return { initial, request, result, event, output, batch, finalData };
}

test("native batch logs prove each advance alongside the final account state", async () => {
  const { initial, request, result, event, output, batch, finalData } = replayableBatch();
  const genesis = decodeTonTransaction(makeTransaction(), address);
  const check = (events: readonly Message[]) => {
    const latest = decodeTonTransaction(makeTransaction({
      lt: 23n, prevTransactionLt: 12n, prevTransactionHash: BigInt(`0x${genesis.hash}`), oldStatus: "active",
      inMessage: { ...credit, body: encodeAdvanceV2(request) },
    }, events), address);
    const source = (id: string) => ({ id, fetchSnapshot: async (): Promise<RawChainSnapshot> => ({
      source: id, network: "testnet", transactionEvidence: "ton-boc", transactions: [genesis, latest],
      account: { address, codeBoc: encode(code), dataBoc: encode(finalData), stateInitBoc: encode(deployment.stateInitCell),
        lastTransaction: { hash: latest.hash, lt: latest.lt } },
    }) });
    return verifyRunFromSources(address, { ...artifact.manifest, ...deployment, address, network: "testnet" }, [source("a"), source("b")],
      { initialState: initial, rom: artifact.assembly.words });
  };
  const verified = await check([output, batch]);
  assert.equal(verified.overall, "verified", verified.errors.join("\n"));
  assert.equal(verified.stateSnapshotsChecked, 1);
  assert.equal(verified.finalStateHash, result.nextStateHash);
  assert.deepEqual(verified.resources?.deploymentData, countDataCells(deployment.data));
  assert.deepEqual(verified.resources?.accountHeadData, countDataCells(finalData));
  assert.equal(verified.resources?.advances.length, 1);
  assert.equal(verified.resources?.advances[0]?.gasUsed, 2n);
  assert.equal(verified.resources?.advances[0]?.totalFeesNano, 3n);
  const forgedBatch = { ...batch, body: encodeBatchAdvancedV2({ ...event, finalPc: event.finalPc + 1 }) };
  for (const messages of [[output], [output, forgedBatch], [output, batch, batch]]) {
    const failed = await check(messages);
    assert.equal(failed.overall, "failed");
    assert.equal(failed.resources, undefined);
    assert.match(failed.errors.join("\n"), /batch advance event differs from replay/);
  }
});

test("replay treats a successful bounced delivery as a no-op", async () => {
  const deploymentReceipt = decodeTonTransaction(makeTransaction(), address);
  const bounced: Message = {
    info: { ...credit.info, bounced: true },
    body: beginCell().storeUint(0xffffffff, 32).storeUint(MESSAGE_PREFIX.deliverInput, 32).endCell(),
  };
  const latest = decodeTonTransaction(makeTransaction({
    lt: 23n, prevTransactionLt: 12n, prevTransactionHash: BigInt(`0x${deploymentReceipt.hash}`), oldStatus: "active",
    inMessage: bounced,
  }, []), address);
  const source = (id: string) => ({ id, fetchSnapshot: async (): Promise<RawChainSnapshot> => ({
    source: id, network: "testnet", transactions: [deploymentReceipt, latest],
    account: { address, codeBoc: encode(code), dataBoc: encode(deployment.data), stateInitBoc: encode(deployment.stateInitCell),
      lastTransaction: { hash: latest.hash, lt: latest.lt } },
  }) });
  const report = await verifyRunFromSources(address, { ...artifact.manifest, ...deployment, address, network: "testnet" },
    [source("a"), source("b")], { initialState: deployment.initialState, rom: artifact.assembly.words });
  assert.equal(report.overall, "verified", report.errors.join("\n"));
  assert.equal(report.deliveredInputs, 0);
  assert.equal(report.finalStateHash, deployment.initialStateHash);
  assert.deepEqual(report.resources?.advances, []);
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
  await assert.rejects(createTestnetHistorySource("toncenter", {
    fetch: async () => new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
  }).fetchSnapshot(address),
    /HTTP 429/);
  assert.equal(await runCli(["capture-testnet", address, "--provider", "unsupported"], { stdout: () => {}, stderr: () => {} }), 2);
});

test("testnet history honors rate-limit headers and caps retry attempts", async () => {
  const endpoint = "https://testnet.toncenter.com/api/v2/getAddressInformation";
  const headers = ["0", "Thu, 01 Jan 1970 00:00:00 GMT"];
  const rateLimited = (retryAfter: string) => new Response("rate limited", { status: 429, headers: { "Retry-After": retryAfter } });
  let calls = 0;
  const recovering = createTestnetHistorySource("toncenter", { fetch: async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, endpoint);
    const header = headers[calls++];
    return header === undefined ? Response.json({ ok: true, result: { state: "uninitialized" } }) : rateLimited(header);
  } });
  await assert.rejects(recovering.fetchSnapshot(address), /account is not active/);
  assert.equal(calls, 3);

  calls = 0;
  const busy = createTestnetHistorySource("toncenter", { fetch: async () => {
    calls += 1;
    return rateLimited("0");
  } });
  await assert.rejects(busy.fetchSnapshot(address), /HTTP 429/);
  assert.equal(calls, 3);
});

test("verify-testnet derives the queried address and replays evidence from both providers", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "tonolith-verify-testnet-"));
  context.after(async () => rm(root, { recursive: true, force: true }));
  await Promise.all(Object.entries(artifact.files).map(([name, contents]) => writeFile(join(root, name), contents)));
  const codePath = join(root, "code.boc");
  await writeFile(codePath, code.toBoc());
  const genesis = makeTransaction();
  const { request, output: legacyEvent, batch, finalData } = replayableBatch();
  const advanced = makeTransaction({
    lt: 23n, prevTransactionLt: 12n, prevTransactionHash: BigInt(`0x${genesis.hash().toString("hex")}`), oldStatus: "active",
    inMessage: { ...credit, body: encodeAdvanceV2(request) },
  }, [legacyEvent, batch]);
  let captureAdvance = false;
  const call = context.mock.method(globalThis, "fetch", async (input: URL) => {
    const toncenter = input.hostname === "testnet.toncenter.com";
    const format = toncenter ? "base64" : "hex";
    const boc = (value: Cell) => value.toBoc().toString(format);
    const receipts = (captureAdvance ? [[advanced, 23], [genesis, 12]] as const : [[genesis, 12]] as const).map(([cell, lt]) => ({
      id: { hash: cell.hash().toString(format), lt }, boc: boc(cell),
    }));
    const id = receipts[0]!.id;
    const results = { code: boc(code), data: boc(captureAdvance ? finalData : deployment.data), balance: "200" };
    if (toncenter) {
      assert.equal(input.searchParams.get("address"), address);
      if (input.pathname.endsWith("/getTransactions")) {
        return Response.json({ ok: true, result: receipts.map((receipt) => ({ transaction_id: receipt.id, data: receipt.boc })) });
      }
      return Response.json({ ok: true, result: { ...results, state: "active", last_transaction_id: id } });
    }
    assert.equal(input.hostname, "testnet.tonapi.io");
    assert.ok(input.pathname.includes(address));
    if (input.pathname.endsWith("/transactions")) return Response.json({ transactions: receipts.map((receipt) => ({ ...receipt.id, raw: receipt.boc })) });
    return Response.json({ ...results, status: "active", last_transaction_hash: id.hash, last_transaction_lt: id.lt });
  });
  const output: string[] = [];
  const errors: string[] = [];
  const io = { stdout: (line: string) => output.push(line), stderr: (line: string) => errors.push(line) };
  assert.equal(await runCli(["verify-testnet"], io), 2);
  assert.equal(await runCli(["verify-testnet", root, "--code", codePath], io), 0, errors.join("\n"));
  assert.equal(call.mock.callCount(), 4);
  const report = JSON.parse(output[0]!);
  assert.equal(report.overall, "verified");
  assert.equal(report.address, address);
  assert.deepEqual(report.sources, ["toncenter-testnet", "tonapi-testnet"]);
  assert.equal(report.providerAgreement, true);
  assert.equal(report.finalStateHash, deployment.initialStateHash);

  assert.equal(await runCli(["benchmark", "testnet", root, "--code", codePath], io), 1);
  assert.match(output[1]!, /no accepted advances to measure/);
  captureAdvance = true;
  assert.equal(await runCli(["benchmark", "testnet", root, "--code", codePath], io), 0, errors.join("\n"));
  const measured = JSON.parse(output[2]!);
  assert.equal(measured.command, "benchmark testnet");
  assert.equal(measured.resources.advances[0].gasUsed, "2");
  assert.equal(measured.resources.advances[0].hash, advanced.hash().toString("hex"));

  const tracePath = join(root, "verified-trace.json");
  assert.equal(await runCli(["verify-testnet", root, "--code", codePath, "--trace", tracePath], io), 0, errors.join("\n"));
  assert.equal(JSON.parse(output[3]!).tracePath, tracePath);
  const trace = decodeTrace(await readFile(tracePath, "utf8"));
  assert.equal(trace.network, "testnet");
  assert.equal(trace.evidence, "testnet");
  assert.equal(trace.frames.length, 1);
  assert.equal(trace.frames[0]?.instructionWord, artifact.assembly.words[0]);
  assert.equal(trace.frames[0]?.transactionHash, advanced.hash().toString("hex"));
  assert.equal(trace.frames[0]?.transactionFinalized, undefined);
  assert.equal(trace.frames[0]?.phase, "committed");
  assert.match(trace.unresolved[0]!, /masterchain finality/);
  assert.equal(call.mock.callCount(), 16);
});
