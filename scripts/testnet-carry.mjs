import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Address, beginCell, Cell, external, internal, storeMessage, toNano } from "@ton/core";
import { signVerify } from "@ton/crypto";
import { WalletContractV4 } from "@ton/ton";
import { encodeAdvanceV2, encodeDispatchOutputV2 } from "../dist/packages/abi/src/messages.js";
import { stateHash } from "../dist/packages/emulator/src/commitments.js";
import { advance, acknowledgeOutput, deliverInput, dispatchOutput } from "../dist/packages/emulator/src/executor.js";
import { STATUS } from "../dist/packages/isa/src/constants.js";
import { buildV2CarryDeployment } from "../dist/packages/sdk/src/carry.js";
import { decodeV2CoreObservation } from "../dist/packages/sdk/src/observation.js";
import { createTestnetHistorySource, readTestnetJson } from "../dist/packages/verifier/src/testnet.js";
import { verifyCarryEvidence } from "../dist/tools/verify-v2-carry.js";

const { values } = parseArgs({ options: {
  broadcast: { type: "boolean" },
  capture: { type: "boolean" },
  "run-salt": { type: "string", default: createHash("sha256").update("tonolith-v2-testnet-carry-1").digest("hex") },
} });
assert(!(values.capture && values.broadcast), "capture and broadcast are separate operations");
assert.match(values["run-salt"], /^[a-f0-9]{64}$/);
const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const write = (file, obj) => writeFileSync(new URL(file, root), JSON.stringify(obj, null, 2) + "\n");

// Acton retains the wallet keys. Inspect only the public v4r2 identity and
// request signatures over the wallet transfer cells via stdin.
function acton(args, input) {
  const result = spawnSync("acton", args, { input, cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Acton ${args[0]} failed`);
  return result.stdout;
}
const info = acton(["script", "scripts/testnet-wallet-info.tolk", "--net", "testnet", "--color", "never"]);
const identity = /^PUBLIC\|([^|]+)\|(\d+)\|(\d+)$/m.exec(info);
assert(identity, "expected the public identity of tonolith-testnet");
const publicKey = Buffer.from(BigInt(identity[2]).toString(16).padStart(64, "0"), "hex");
const wallet = WalletContractV4.create({ workchain: 0, publicKey, walletId: Number(identity[3]) });
assert(wallet.address.equals(Address.parse(identity[1])), "expected a workchain-zero v4r2 Acton wallet");

const descriptor = {
  initializer: wallet.address.toRawString(), runSalt: values["run-salt"],
  lowSource: read("programs/v2/add8-low.tasm"), highSource: read("programs/v2/add8-high.tasm"),
  bootstrapCode: JSON.parse(read("build/TonolithBootstrapV2.json")).code_boc64,
  runtimeCode: JSON.parse(read("build/TonolithCoreV2.json")).code_boc64,
};
const previous = JSON.parse(read("benchmarks/v2/carry-local-validator.json")).descriptor;
for (const field of ["lowSource", "highSource", "runtimeCode", "bootstrapCode"]) {
  assert.equal(descriptor[field], previous[field], `${field} differs from the private-validator run`);
}
const { cores, runId } = buildV2CarryDeployment({
  ...descriptor, initializer: wallet.address, bootstrapCode: Cell.fromBase64(descriptor.bootstrapCode),
  runtimeCode: Cell.fromBase64(descriptor.runtimeCode),
});
const addresses = cores.map((core) => core.bootstrap.address);
const friendly = (address) => address.toString({ testOnly: true });
console.log({ network: "testnet", runId, initializer: friendly(wallet.address), addresses: addresses.map(friendly) });

// Each checkpoint is a pair of complete architectural state hashes. Advance
// instructions are single-step, grouped only at the sending wallet.
function planTransfers() {
  const states = cores.map((core) => core.runtime.initialState);
  const batches = [];
  const record = (messages) => batches.push({ messages, hashes: states.map(stateHash) });
  record(cores.map((core, i) => internal({
    to: addresses[i], init: core.bootstrap.stateInit, body: core.body, bounce: false, value: toNano("0.4"),
  })));
  let queryId = 0n;
  const tick = (i) => {
    const state = states[i];
    const request = {
      runId, queryId: queryId++, expectedStateHash: stateHash(state), expectedAdvanceCount: state.advanceCount,
      maxInstructions: 1, maxOutputs: 16,
    };
    const result = advance(state, { rom: cores[i].artifact.assembly.words }, request);
    assert.equal(result.executed, 1);
    states[i] = result.state;
    return internal({ to: addresses[i], value: toNano("0.01"), body: encodeAdvanceV2(request) });
  };
  function finish(i) {
    let batch = [];
    while (states[i].status === STATUS.running && states[i].advanceCount < 16n) {
      batch.push(tick(i));
      if (batch.length === 4) {
        record(batch);
        batch = [];
      }
    }
    if (batch.length > 0) record(batch);
    assert.equal(states[i].status, STATUS.halted);
  }
  record([tick(1)]);
  finish(0);
  assert.deepEqual(states[0].outbox.map((output) => output.value), [0, 1]);
  for (const { outputId, sourcePort } of states[0].outbox) {
    const request = { runId, outputId, expectedStateHash: stateHash(states[0]) };
    const { message } = dispatchOutput(states[0], request);
    // Two dispatches in one wallet order reach the low core before the first
    // acknowledgement retires the output.
    const messages = [];
    for (let index = 0; index < (sourcePort === 0 ? 2 : 1); index++) {
      messages.push(internal({ to: addresses[0], value: toNano("0.04"),
        body: encodeDispatchOutputV2({ ...request, queryId: queryId++ }) }));
      const received = deliverInput(states[1], message);
      assert.equal(received.duplicate, index === 1);
      states[1] = received.state;
      states[0] = acknowledgeOutput(states[0], received.acknowledgement).state;
    }
    record(messages);
  }
  finish(1);
  assert.equal(states[1].inputCount, 2n);
  assert.equal(states[0].outbox.length, 0);
  return batches;
}
const batches = planTransfers();
const total = batches.flatMap(({ messages }) => messages).reduce((sum, msg) => sum + msg.info.value.coins, 0n);
console.log({ batches: batches.length, attachedNano: String(total), finalStates: batches.at(-1).hashes });

const center = "https://testnet.toncenter.com/api/v2/";
const headers = new Headers({ Accept: "application/json" });
if (process.env.TONCENTER_API_KEY) headers.set("X-API-Key", process.env.TONCENTER_API_KEY);
let nextRequest = 0;
async function pacedFetch(url, options) {
  await sleep(Math.max(0, nextRequest - Date.now()));
  nextRequest = Date.now() + 1350;
  return fetch(url, options);
}
async function account(address) {
  const url = new URL("getAddressInformation", center);
  url.searchParams.set("address", address.toRawString());
  const data = await readTestnetJson(url, "toncenter-testnet", pacedFetch, headers);
  assert(data.ok && data.result);
  return data.result;
}
async function observe() {
  const observed = [];
  for (const [i, address] of addresses.entries()) {
    const current = await account(address);
    if (current.state === "uninitialized" && BigInt(current.balance) === 0n) {
      observed.push(null);
      continue;
    }
    assert.equal(current.state, "active");
    assert.equal(Cell.fromBase64(current.code).hash().toString("hex"), cores[i].runtime.codeHash);
    const view = decodeV2CoreObservation(Cell.fromBase64(current.data));
    assert.equal(view.runId, runId);
    assert.equal(view.coreId, i);
    observed.push(view.stateHash);
  }
  return observed;
}

async function signTransfer(payload) {
  const response = JSON.parse(acton(["wallet", "sign", "tonolith-testnet", "--json"], payload.toBoc().toString("base64")));
  const signed = Cell.fromBoc(Buffer.from(response.signed_body, "hex"))[0].beginParse();
  const signature = signed.loadBuffer(64);
  assert(signed.asCell().equals(payload) && signVerify(payload.hash(), signature, publicKey));
  return signature;
}

async function send(messages) {
  const current = await account(wallet.address);
  assert(["uninitialized", "active"].includes(current.state));
  const init = current.state === "active" ? undefined : wallet.init;
  if (!init) assert(Cell.fromBase64(current.code).equals(wallet.init.code));
  const seqno = init ? 0 : Cell.fromBase64(current.data).beginParse().loadUint(32);
  const value = messages.reduce((sum, message) => sum + message.info.value.coins, 0n);
  assert(BigInt(current.balance) >= value + toNano("0.05"), "insufficient testnet balance");
  const body = await wallet.createTransfer({ seqno, messages, sendMode: 3, signer: signTransfer });
  const message = beginCell().store(storeMessage(external({ to: wallet.address, init, body }))).endCell();
  // A rate-limit retry resubmits exactly the same signed wallet sequence.
  const submit = () => pacedFetch(new URL("sendBocReturnHash", center), {
    method: "POST", headers: { ...Object.fromEntries(headers), "Content-Type": "application/json" },
    body: JSON.stringify({ boc: message.toBoc().toString("base64") }), signal: AbortSignal.timeout(20000),
  });
  let response = await submit();
  for (const delay of [3500, 7000, 14000]) {
    if (response.status !== 429) break;
    await response.body?.cancel();
    await sleep(delay);
    response = await submit();
  }
  if (!response.ok) throw new Error(`testnet submission HTTP ${response.status} at wallet seqno ${seqno}`);
  const result = await response.json();
  assert(result.ok);
  console.log({ seqno, externalHash: result.result.hash });
}

async function broadcast() {
  const observed = await observe();
  const fresh = observed.every((hash) => hash === null);
  const at = batches.findIndex(({ hashes }) => hashes.every((hash, i) => observed[i] === hash));
  assert(fresh || at >= 0, "unexpected checkpoint, inspect both accounts before resuming");
  if (fresh) assert(BigInt((await account(wallet.address)).balance) >= total + toNano("0.1"));
  for (const [index, { hashes, messages }] of batches.entries()) {
    if (index <= at) continue;
    await send(messages);
    const deadline = Date.now() + 120000;
    for (;;) {
      await sleep(3400);
      if ((await observe()).every((hash, i) => hashes[i] === hash)) break;
      if (Date.now() >= deadline) throw new Error(`checkpoint ${index} not confirmed, inspect before resuming`);
    }
    console.log({ checkpoint: index, hashes });
  }
}

if (values.broadcast) await broadcast();
if (values.capture) {
  const evidence = [];
  for (const address of addresses) {
    const sources = [];
    for (const provider of ["toncenter", "tonapi"]) {
      const apiKey = process.env[provider === "toncenter" ? "TONCENTER_API_KEY" : "TONAPI_KEY"];
      sources.push(await createTestnetHistorySource(provider, { apiKey, fetch: pacedFetch }).fetchSnapshot(address.toRawString()));
    }
    evidence.push(sources);
  }
  const capture = { descriptor, network: "testnet", evidence };
  write("build/carry-testnet.json", capture);
  const report = await verifyCarryEvidence(capture);
  if (!report.verified) throw new Error("testnet replay failed, inspect build/carry-testnet.json");
  write("build/carry-testnet-finality.json", report.finality);
  console.log({ verified: report.verified, finalized: report.finality.length, outputs: report.carryOutputs });
}
