import assert from "node:assert/strict";
import test from "node:test";
import { Address, beginCell } from "@ton/core";
import { buildArtifact } from "../../packages/artifact/src/manifest.js";
import { createToncenterTestnetKeeperProvider, runKeeperOnce, planNextAction } from "../../packages/keeper/src/index.js";
import { STATUS } from "../../packages/isa/src/constants.js";
import { buildV2StateInitFromArtifact } from "../../packages/sdk/src/stateinit.js";

const artifact = buildArtifact("NOP\n", { name: "keeper-fixture", compiler: { name: "tonolith-assembler", version: "2.0.0-test", gitCommit: "d".repeat(40), node: "v26.7.0" } });
const base = {
  address: "0:" + "12".repeat(32),
  runId: artifact.manifest.runId,
  codeHash: "ab".repeat(32),
  network: "testnet" as const,
  artifactMaxInstructions: 1,
  artifactMaxOutputs: 16,
  maxInstructions: 1,
  maxOutputs: 1,
  advanceValueNano: 10_000_000n,
  dispatchValueNano: 20_000_000n,
};

function observation(overrides: Partial<Parameters<typeof planNextAction>[1]> = {}) {
  return {
    address: base.address,
    network: "testnet" as const,
    codeHash: base.codeHash,
    runId: base.runId,
    stateHash: "ef".repeat(32),
    advanceCount: 4n,
    status: STATUS.running,
    pendingOutputs: [],
    inputCount: 0n,
    ...overrides,
  };
}

test("keeper prioritizes pending delivery and binds the observed state", () => {
  const action = planNextAction(base, observation({ pendingOutputs: [{ outputId: "01".repeat(32) }] }));
  assert.equal(action?.kind, "dispatchOutput");
  assert.equal(action?.reason, "delivery-priority");
  assert.equal(action?.expectedStateHash, "ef".repeat(32));
});

test("keeper plans a single bounded advance only for a fresh runnable core", () => {
  const action = planNextAction(base, observation());
  assert.equal(action?.kind, "advance");
  assert.equal(action?.expectedAdvanceCount, 4n);
  assert.throws(() => planNextAction(base, observation({ codeHash: "cd".repeat(32) })), /code hash mismatch/);
  assert.throws(() => planNextAction({ ...base, maxInstructions: 2 }, observation()), /exceeds artifact limit/);
  assert.equal(planNextAction(base, observation({ status: STATUS.waitingInput })), undefined);
});

test("keeper runner is read-only without a wallet and never retries unknown submission state", async () => {
  const provider = { id: "fixture-a", readCore: async () => observation() };
  const planned = await runKeeperOnce(base, provider);
  assert.equal(planned.action?.kind, "advance");
  assert.equal(planned.wallet, undefined);
  let submitted = 0;
  const result = await runKeeperOnce(base, provider, {
    id: "wallet-fixture",
    submitInternal: async () => { submitted += 1; return { acceptedByRpc: false }; },
    waitForFinality: async () => ({ finalized: false }),
  });
  assert.equal(submitted, 1);
  assert.equal(result.finalized, false);
  assert.match(result.errors[0] ?? "", /no retry/);
});

test("keeper reports the action and accepted transaction when finality lookup fails", async () => {
  const provider = { id: "fixture-a", readCore: async () => observation() };
  const submission = { acceptedByRpc: true, transactionHash: "56".repeat(32) };
  let submitted = 0;
  const result = await runKeeperOnce(base, provider, {
    id: "wallet-fixture",
    submitInternal: async () => { submitted += 1; return submission; },
    waitForFinality: async (hash) => {
      assert.equal(hash, submission.transactionHash);
      throw new Error("finality lookup timed out");
    },
  });
  assert.equal(submitted, 1);
  assert.equal(result.action?.kind, "advance");
  assert.deepEqual(result.submission, submission);
  assert.equal(result.finalized, undefined);
  assert.deepEqual(result.errors, ["finality lookup timed out"]);
});

test("Toncenter provider plans against the code and data from one testnet response", async () => {
  const code = beginCell().storeUint(1, 1).endCell();
  const deployment = buildV2StateInitFromArtifact(code, artifact);
  const provider = createToncenterTestnetKeeperProvider({
    apiKey: "fixture-only",
    fetch: async (input, init) => {
      assert(input instanceof URL);
      assert.equal(input.host, "testnet.toncenter.com");
      assert.equal(input.pathname, "/api/v2/getAddressInformation");
      assert.equal(input.searchParams.get("address"), deployment.address.toRawString());
      assert.equal(new Headers(init?.headers).get("X-API-Key"), "fixture-only");
      return Response.json({ ok: true, result: { state: "active", code: code.toBoc().toString("base64"), data: deployment.data.toBoc().toString("base64") } });
    },
  });
  const result = await runKeeperOnce({ ...base, address: deployment.address.toString({ testOnly: true }), codeHash: deployment.codeHash }, provider);
  assert.equal(result.provider, "toncenter-testnet");
  assert.equal(result.action?.kind, "advance");
  assert.equal(result.action?.expectedStateHash, deployment.initialStateHash);
  assert.equal(result.action?.expectedAdvanceCount, 0n);
  assert.deepEqual(result.errors, []);
});

test("Toncenter provider rejects failed, inactive, and incomplete observations", async () => {
  const address = Address.parse(base.address).toString({ testOnly: true });
  for (const [response, error] of [
    [new Response(null, { status: 429 }), /HTTP 429/],
    [Response.json(null), /invalid account response/],
    [Response.json({ ok: true }), /invalid account response/],
    [Response.json({ ok: true, result: { state: "uninitialized" } }), /is not active/],
    [Response.json({ ok: true, result: { state: "active" } }), /code or data BOC/],
    [Response.json({ ok: true, result: { state: "active", code: "", data: "a" } }), /code or data BOC/],
    [Response.json({ ok: true, result: { state: "active", code: "a", data: "" } }), /code or data BOC/],
    [Response.json({ ok: true, result: { state: "active", code: "a" } }), /code or data BOC/],
  ] as const) {
    const provider = createToncenterTestnetKeeperProvider({ fetch: async () => response });
    await assert.rejects(provider.readCore(address), error);
  }
});
