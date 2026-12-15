import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Address, Cell, beginCell, contractAddress, loadShardAccount, loadTransaction, toNano } from "@ton/core";
import { keyPairFromSeed, sign, signVerify } from "@ton/crypto";
import { buildArtifact } from "../../dist/packages/artifact/src/manifest.js";
import { romRootCell } from "../../dist/packages/artifact/src/memory.js";
import { step } from "../../dist/packages/emulator/src/executor.js";
import { STATUS } from "../../dist/packages/isa/src/constants.js";
import { buildV2StateInitFromArtifact } from "../../dist/packages/sdk/src/stateinit.js";
import { readTransactionMessageHashes } from "../../dist/packages/verifier/src/transaction.js";

const root = new URL("./", import.meta.url);
const principal = toNano("0.5");
const policySteps = 16;
const variants = ["strict", "reviewed"];
const implementations = [
  { variant: 0, kind: "direct", contract: "DirectStrictEscrow" },
  { variant: 0, kind: "tonolith", contract: "PolicyEscrow" },
  { variant: 1, kind: "direct", contract: "DirectReviewedEscrow" },
  { variant: 1, kind: "tonolith", contract: "PolicyEscrow" },
];
const roles = ["primary", "backup", "customer", "auditor"];
const hash = (label) => createHash("sha256").update(label).digest();
const actors = Object.fromEntries(roles.map((role) => [role, {
  // Deterministic public fixtures for the isolated Acton emulator.
  ...keyPairFromSeed(hash(`tonolith escrow fixture key ${role}`)),
  address: new Address(0, hash(`tonolith escrow fixture recipient ${role}`)),
}]));
const cases = [
  { name: "primary-before-deadline", offset: 99, action: 1, exit: [0, 0] },
  { name: "backup-at-takeover", offset: 100, action: 2, exit: [0, 0] },
  { name: "refund-at-deadline", offset: 200, action: 3, exit: [0, 0] },
  { name: "audited-late-primary", offset: 100, action: 1, audit: "auditor", exit: [214, 0] },
  { name: "unaudited-late-primary", offset: 199, action: 1, exit: [214, 214] },
  { name: "early-backup", offset: 99, action: 2, exit: [213, 213] },
  { name: "early-refund", offset: 199, action: 3, exit: [213, 213] },
  { name: "expired-primary", offset: 200, action: 1, audit: "auditor", exit: [213, 213] },
  { name: "wrong-worker", offset: 10, action: 1, signer: "backup", exit: [212, 212] },
  { name: "invalid-audit", offset: 100, action: 1, audit: "backup", exit: [212, 212] },
  { name: "different-job", offset: 10, action: 1, otherJob: true, exit: [211, 211] },
];
const termsKeys = beginCell()
  .storeBuffer(actors.primary.publicKey).storeBuffer(actors.backup.publicKey).storeBuffer(actors.customer.publicKey)
  .storeRef(beginCell().storeBuffer(actors.auditor.publicKey).endCell()).endCell();
const recipients = beginCell()
  .storeAddress(actors.primary.address).storeAddress(actors.backup.address).storeAddress(actors.customer.address).endCell();

const artifacts = await Promise.all(variants.map(async (variant) => {
  const source = await readFile(new URL(`policies/${variant}.tasm`, root), "utf8");
  const artifact = buildArtifact(source, { name: `escrow-${variant}`, fileName: `${variant}.tasm` });
  assert.equal(artifact.assembly.entryPc, 0);
  return { artifact, rom: romRootCell(artifact.assembly.words) };
}));
const samples = cases.map((scenario, index) => {
  const start = 1_800_000_000 + index * 1000;
  const job = hash(`tonolith escrow fixture job ${scenario.name}`);
  const terms = beginCell().storeBuffer(job).storeUint(start + 100, 32).storeUint(start + 200, 32)
    .storeCoins(principal).storeRef(termsKeys).storeRef(recipients).endCell();
  const claim = beginCell().storeUint(0x54455331, 32)
    .storeBuffer(scenario.otherJob ? hash("unrelated job") : terms.hash()).storeUint(scenario.action, 4).endCell();
  const signer = actors[scenario.signer ?? roles[scenario.action - 1]];
  const signature = beginCell().storeBuffer(sign(claim.hash(), signer.secretKey)).endCell();
  const review = scenario.audit === undefined ? null
    : beginCell().storeBuffer(sign(claim.hash(), actors[scenario.audit].secretKey)).endCell();
  const body = beginCell().storeUint(0x54455332, 32).storeRef(claim).storeRef(signature).storeMaybeRef(review).endCell();
  return { ...scenario, index, now: start + scenario.offset, terms, body };
});

function verifyClaim({ now, terms, body }, artifact, rom) {
  const request = body.beginParse();
  assert.equal(request.loadUint(32), 0x54455332);
  const claim = request.loadRef();
  const signature = request.loadRef().beginParse().loadBuffer(64);
  const review = request.loadMaybeRef()?.beginParse().loadBuffer(64);
  request.endParse();

  const stored = terms.beginParse();
  stored.loadBuffer(32);
  const job = terms.hash();
  const backupAt = stored.loadUint(32);
  const refundAt = stored.loadUint(32);
  const amount = stored.loadCoins();
  const keys = stored.loadRef().beginParse();
  const publicKeys = [keys.loadBuffer(32), keys.loadBuffer(32), keys.loadBuffer(32)];
  const auditor = keys.loadRef().beginParse().loadBuffer(32);
  const payoutAddresses = stored.loadRef().beginParse();
  const destinations = [payoutAddresses.loadAddress(), payoutAddresses.loadAddress(), payoutAddresses.loadAddress()];
  stored.endParse();

  const data = claim.beginParse();
  assert.equal(data.loadUint(32), 0x54455331);
  const proposedJob = data.loadBuffer(32);
  const action = data.loadUint(4);
  data.endParse();
  if (!proposedJob.equals(job) || action < 1 || action > 3) return { exit: 211 };
  const phase = now < backupAt ? 1 : now < refundAt ? 2 : 3;
  if (action !== phase && !(action === 1 && phase === 2)) return { exit: 213 };

  const claimHash = claim.hash();
  if (!signVerify(claimHash, signature, publicKeys[action - 1]) ||
      (review !== undefined && !signVerify(claimHash, review, auditor))) return { exit: 212 };

  const { initialState } = buildV2StateInitFromArtifact(Cell.EMPTY, artifact);
  let state = {
    ...initialState,
    config: { ...initialState.config, runId: "0".repeat(64), staticCommitment: rom.hash().toString("hex") },
  };
  state.registers[0] = action;
  state.registers[1] = phase;
  state.registers[2] = review === undefined ? 0 : 1;
  const outputs = [];
  for (let index = 0; index < policySteps && state.status === STATUS.running; index += 1) {
    const word = artifact.assembly.words[state.pc];
    if ((word >> 12) === 15 && word !== 0xf000 && word !== 0xf001) break;
    const result = step(state, { rom: artifact.assembly.words });
    if (result.legacyOutput !== undefined) outputs.push(result.legacyOutput.value);
    state = result.state;
  }
  const steps = Number(state.instructionCount);
  if (state.status !== STATUS.halted || outputs.length !== 1 || outputs[0] !== 1) return { exit: 214, steps };
  return { exit: 0, steps, action, destination: destinations[action - 1].toRawString(), amountNano: amount.toString() };
}

let fixtureCases = null;
for (const sample of samples.toReversed()) {
  const item = beginCell().storeUint(sample.index, 8).storeUint(sample.now, 32)
    .storeUint(sample.exit[0], 8).storeUint(sample.exit[1], 8)
    .storeRef(sample.terms).storeRef(sample.body).storeMaybeRef(fixtureCases).endCell();
  fixtureCases = item;
}
const fixture = beginCell().storeRef(artifacts[0].rom).storeRef(artifacts[1].rom).storeRef(fixtureCases).endCell();
await mkdir(new URL("build/", root), { recursive: true });
await writeFile(new URL("build/fixtures.hex", root), fixture.toBoc().toString("hex"));

const result = spawnSync("acton", ["test", "tests/escrow.test.tolk", "--color", "never",
  "--save-test-trace", "build/traces"], { cwd: fileURLToPath(root), encoding: "utf8" });
if (result.error !== undefined) throw result.error;
if (result.status !== 0) throw new Error(result.stdout + result.stderr);
process.stderr.write(result.stdout);

const traceFile = "build/traces/test_direct_and_Tonolith_policy_escrow_settle_the_same_signed_claims_trace.json";
const trace = JSON.parse(await readFile(new URL(traceFile, root), "utf8"));
const traces = new Map(trace.traces.map(({ name, transactions }) => [name, transactions]));
assert.equal(traces.size, trace.traces.length, "duplicate trace name");
const codes = new Map(await Promise.all([...new Set(implementations.map(({ contract }) => contract))].map(async (name) => {
  const build = JSON.parse(await readFile(new URL(`build/${name}.json`, root), "utf8"));
  return [name, Cell.fromBase64(build.code_boc64)];
})));

function activeSnapshot(raw, address, code) {
  const account = loadShardAccount(raw.beginParse());
  assert(account.account?.addr.equals(address));
  const state = account.account.storage.state;
  assert.equal(state.type, "active");
  assert(state.state.code?.equals(code));
  assert(state.state.data);
  return { account, data: state.state.data };
}

function transactionFrom(entry) {
  const cell = Cell.fromBase64(entry.raw_transaction);
  const tx = loadTransaction(cell.beginParse());
  const before = Cell.fromBase64(entry.shard_account_before);
  const after = Cell.fromBase64(entry.shard_account);
  assert(before.refs[0].hash().equals(tx.stateUpdate.oldHash));
  assert(after.refs[0].hash().equals(tx.stateUpdate.newHash));
  const head = loadShardAccount(after.beginParse());
  assert.equal(head.lastTransactionLt, tx.lt);
  assert.equal(head.lastTransactionHash, BigInt(`0x${cell.hash().toString("hex")}`));
  return { cell, tx, before, after };
}

function readEscrowTrace(sample, implementation, index, expected) {
  const code = codes.get(implementation.contract);
  const rom = implementation.kind === "tonolith" ? artifacts[implementation.variant].rom : null;
  const storage = (settled) => beginCell().storeUint(settled, 4).storeRef(sample.terms).storeMaybeRef(rom).endCell();
  const address = contractAddress(0, { code, data: storage(0) });
  const traceAt = (phase) => {
    const entries = traces.get(`escrow-${sample.index}-${index}-${phase}`);
    assert(entries !== undefined && entries.length >= 1);
    return entries.map(transactionFrom);
  };
  const deployment = traceAt("deploy");
  assert.equal(deployment.length, 1);
  const deployed = deployment[0];
  const init = deployed.tx.inMessage?.init;
  assert(init?.code?.equals(code) && init.data?.equals(storage(0)));
  assert(activeSnapshot(deployed.after, address, code).data.equals(storage(0)));

  const settlement = traceAt("settle");
  const first = settlement[0];
  const before = activeSnapshot(first.before, address, code);
  const after = activeSnapshot(first.after, address, code);
  assert(first.tx.inMessage?.body.equals(sample.body));
  assert.equal(first.tx.now, sample.now);
  assert(before.data.equals(storage(0)));
  assert(after.data.equals(storage(expected.action ?? 0)));
  assert.equal(first.tx.prevTransactionLt, deployed.tx.lt);
  assert.equal(first.tx.prevTransactionHash, BigInt(`0x${deployed.cell.hash().toString("hex")}`));
  const execution = first.tx.description;
  assert.equal(execution.type, "generic");
  assert.equal(execution.computePhase.type, "vm");
  assert.equal(execution.computePhase.exitCode, expected.exit);
  assert.equal(execution.aborted, expected.exit !== 0);
  const outgoing = [...first.tx.outMessages].sort(([left], [right]) => left - right).map(([, message]) => message);
  let duplicate;
  if (expected.exit === 0) {
    assert(execution.actionPhase?.success);
    assert.equal(settlement.length, 2);
    assert.equal(outgoing.length, 2);
    const transfer = outgoing.find(({ info }) => info.type === "internal");
    const log = outgoing.find(({ info }) => info.type === "external-out").body.beginParse();
    assert.equal(transfer.info.dest.toRawString(), expected.destination);
    assert.equal(transfer.info.value.coins.toString(), expected.amountNano);
    assert.equal(log.loadUint(32), 0x54455333);
    assert(log.loadBuffer(32).equals(sample.terms.hash()));
    assert(log.loadBuffer(32).equals(sample.body.refs[0].hash()));
    assert.equal(log.loadUint(4), expected.action);
    assert.equal(log.loadCoins().toString(), expected.amountNano);
    log.endParse();
    assert.equal(readTransactionMessageHashes(settlement[1].cell).inbound,
      readTransactionMessageHashes(first.cell).outbound[outgoing.indexOf(transfer)]);

    const [repeated, ...children] = traceAt("duplicate");
    assert.equal(children.length, 0);
    assert(repeated.tx.inMessage?.body.equals(sample.body));
    const duplicateBefore = activeSnapshot(repeated.before, address, code).data;
    const duplicateAfter = activeSnapshot(repeated.after, address, code).data;
    assert(duplicateBefore.equals(after.data) && duplicateAfter.equals(duplicateBefore));
    assert.equal(repeated.tx.prevTransactionHash, BigInt(`0x${first.cell.hash().toString("hex")}`));
    assert.equal(repeated.tx.description.computePhase.exitCode, 210);
    assert.equal(repeated.tx.outMessagesCount, 0);
    duplicate = { stateHash: duplicateAfter.hash().toString("hex"), feesNano: repeated.tx.totalFees.coins.toString() };
  } else {
    assert.equal(settlement.length, 1);
    assert.equal(outgoing.length, 0);
  }
  return {
    code: code.hash().toString("hex"), address: address.toRawString(), exitCode: expected.exit,
    gas: Number(execution.computePhase.gasUsed), settlementTransactions: settlement.length,
    settlementFeesNano: settlement.reduce((sum, { tx }) => sum + tx.totalFees.coins, 0n).toString(),
    deploymentFeesNano: deployed.tx.totalFees.coins.toString(), duplicate,
  };
}

const evidence = samples.map((sample) => {
  const results = artifacts.map(({ artifact, rom }) => verifyClaim(sample, artifact, rom));
  assert.deepEqual(results.map(({ exit }) => exit), sample.exit, sample.name);
  const measured = implementations.map((implementation, index) => ({
    policy: variants[implementation.variant], implementation: implementation.kind,
    ...readEscrowTrace(sample, implementation, index, results[implementation.variant]),
  }));
  return { scenario: sample.name, now: sample.now, job: sample.terms.hash().toString("hex"), replay: results, measured };
});
const report = {
  evidence: "acton-emulator",
  contracts: Object.fromEntries([...codes].map(([name, code]) => [name, {
    codeHash: code.hash().toString("hex"), codeBocBytes: code.toBoc().length,
  }])),
  policies: artifacts.map(({ artifact, rom }, index) => ({
    name: variants[index], programId: artifact.manifest.programId, romHash: rom.hash().toString("hex"),
    romBocBytes: rom.toBoc().length,
  })),
  cases: evidence,
};
console.log(JSON.stringify(report, null, 2));
