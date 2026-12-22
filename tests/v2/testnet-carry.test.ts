import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Address, Cell } from "@ton/core";
import { buildV2CarryDeployment } from "../../packages/sdk/src/carry.js";
import { verifyV2CarryHistory, type TestnetReceiptFinality } from "../../packages/verifier/src/index.js";
import type { CarryEvidenceFile } from "../../tools/verify-v2-carry.js";

const read = (file: string) => JSON.parse(readFileSync(new URL(`../../benchmarks/v2/${file}`, import.meta.url), "utf8"));

test("public carry replays both histories and matches the archived finality and fees", async () => {
  const { descriptor, network, evidence } = read("carry-testnet.json") as CarryEvidenceFile;
  const finality = read("carry-testnet-finality.json") as TestnetReceiptFinality[];
  assert.equal(network, "testnet");
  const plan = buildV2CarryDeployment({
    ...descriptor,
    bootstrapCode: Cell.fromBase64(descriptor.bootstrapCode),
    runtimeCode: Cell.fromBase64(descriptor.runtimeCode),
    initializer: Address.parse(descriptor.initializer),
  });
  assert.equal(plan.runId, "a0c0491fc153b120e0b2c7d5a1f5c2be0eef7cfc5232f763d4706c8cbbb8b714");
  for (const pair of evidence) {
    assert.deepEqual(pair.map((capture) => capture.source), ["toncenter-testnet", "tonapi-testnet"]);
  }
  const report = await verifyV2CarryHistory(plan, network, evidence);
  assert(report.verified);
  assert.deepEqual(report.carryOutputs, [1]);
  assert.deepEqual(report.cores.map((core) => core.totalFeesNano), ["32852412", "27128216"]);
  assert.deepEqual(report.cores.map((core) => core.executedInstructions), [10n, 7n]);
  assert.equal(report.duplicate.repeatedTransaction, "52343e399a33defc6ae9c01c179206632df0e117ea6f4817778ee2d9d62f64a2");
  assert.equal(report.duplicate.beforeStateHash, report.duplicate.afterStateHash);
  // The online verifier separately follows the shard links through both APIs.
  const receipts = report.fees.flatMap((rows, i) => rows.map(({ hash, lt, totalFeesNano }) => ({
    address: plan.cores[i]!.bootstrap.address.toRawString(), hash, lt, feesNano: totalFeesNano.toString(),
  })));
  assert.equal(receipts.length, 28);
  assert.deepEqual(finality.map(({ address, hash, lt, feesNano }) => ({ address, hash, lt, feesNano })), receipts);
});
