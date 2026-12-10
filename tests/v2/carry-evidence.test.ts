import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { verifyTestnetReceiptFinality } from "../../packages/verifier/src/finality.js";
import { verifyCarryEvidence, type CarryEvidenceFile } from "../../tools/verify-v2-carry.js";

const fixture = JSON.parse(readFileSync(
  new URL("../../benchmarks/v2/carry-local-validator.json", import.meta.url), "utf8",
)) as CarryEvidenceFile;

test("the private validator's two carry histories reproduce delivery, ACKs, and duplicate idempotence", async () => {
  const result = await verifyCarryEvidence(fixture);
  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.deepEqual(result.carryOutputs, [1]);
  assert.equal(result.inputLinks.length, 3);
  assert.equal(result.acknowledgementLinks.length, 3);
  assert.equal(result.cores[1]?.duplicateDeliveries, 1);
  assert.equal(result.duplicate.repeatedTransaction, "81e97b4bbd206c0ed0a1e69acac481ea70da13650ceb14efcced1dc77d8e9df2");
  assert.equal(result.duplicate.beforeStateHash, "1ad143f269bc336104fa3dac354f27c5516f65f0d2655376aa23d9a30d91312e");
  assert.equal(result.duplicate.afterStateHash, result.duplicate.beforeStateHash);
  assert.deepEqual(result.cores.map((core) => core.totalFeesNano), ["42563398", "26972694"]);
  assert.equal(result.cores[0]?.executedInstructions, 10n);
  assert.equal(result.cores[1]?.executedInstructions, 7n);

  const otherSalt = "a".repeat(64);
  const mismatched = await verifyCarryEvidence({ ...fixture, descriptor: { ...fixture.descriptor, runSalt: otherSalt } });
  assert.equal(mismatched.verified, false);
  await assert.rejects(verifyCarryEvidence({ ...fixture, network: "testnet" }), /needs captures from TONCenter and TonAPI/);
});

test("testnet finality corroborates fees and follows the masterchain shard tip to the transaction block", async () => {
  const snapshot = fixture.evidence[0]![0]!;
  const receipt = snapshot.transactions[0]!;
  const address = snapshot.account.address;
  const target = "(0,8000000000000000,51)";
  const tip = "(0,8000000000000000,52)";
  const master = "(-1,8000000000000000,124)";
  const testnet = { ...snapshot, network: "testnet", transactions: [receipt] };
  const block = (workchain: number, seqno: number, prev_refs: string[] = []) => ({
    global_id: -3, workchain_id: workchain, seqno, prev_refs,
    shard: "8000000000000000", root_hash: "e".repeat(64), file_hash: "f".repeat(64),
  });
  const center = {
    account: address, hash: Buffer.from(receipt.hash, "hex").toString("base64"), lt: receipt.lt,
    total_fees: receipt.feesNano, mc_block_seqno: 124, finality: "finalized", emulated: false,
    block_ref: { workchain: 0, shard: "8000000000000000", seqno: 51 },
  };
  const other = { account: { address }, hash: receipt.hash, lt: Number(receipt.lt), total_fees: Number(receipt.feesNano), block: target };

  const check = (overrides: {
    center?: Partial<typeof center>; other?: Partial<typeof other>; tips?: string[]; globalId?: number; masterFileHash?: string;
  } = {}) => verifyTestnetReceiptFinality([testnet], {
    tonCenterKey: "mock-center",
    tonApiKey: "mock-api",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (url.hostname === "testnet.toncenter.com") {
        assert.equal(headers.get("X-API-Key"), "mock-center");
        if (url.pathname.endsWith("/blocks")) {
          assert.equal(url.searchParams.get("workchain"), "-1");
          assert.equal(url.searchParams.get("seqno"), "124");
          const info = block(-1, 124);
          return Response.json({ blocks: [{
            ...info, workchain: info.workchain_id,
            root_hash: Buffer.from(info.root_hash, "hex").toString("base64"),
            file_hash: Buffer.from(overrides.masterFileHash ?? info.file_hash, "hex").toString("base64"),
          }] });
        }
        assert.equal(url.searchParams.get("account"), address);
        return Response.json({ transactions: [{ ...center, ...overrides.center }] });
      }
      assert.equal(headers.get("Authorization"), "Bearer mock-api");
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith("/transactions")) return Response.json({ transactions: [{ ...other, ...overrides.other }] });
      if (path.endsWith("/shards")) return Response.json({
        shards: (overrides.tips ?? [tip]).map((last_known_block_id) => ({ last_known_block_id })),
      });
      if (path.endsWith(master)) return Response.json({ ...block(-1, 124), global_id: overrides.globalId ?? -3 });
      if (path.endsWith(tip)) return Response.json(block(0, 52, [target]));
      assert(path.endsWith(target), path);
      return Response.json(block(0, 51));
    },
  });

  const [proof] = await check();
  assert.equal(proof?.feesNano, receipt.feesNano);
  assert.equal(proof?.shard.id, target);
  assert.equal(proof?.masterchain.id, master);
  await assert.rejects(check({ center: { finality: "pending" } }), /has not finalized/);
  await assert.rejects(check({ center: { total_fees: "1" } }), /do not corroborate receipt identity and fees/);
  await assert.rejects(check({ other: { block: tip } }), /disagree on the shard block/);
  await assert.rejects(check({ tips: [] }), /does not reference shard block/);
  await assert.rejects(check({ globalId: -239 }), /did not identify testnet block/);
  await assert.rejects(check({ masterFileHash: "d".repeat(64) }), /disagree on finalized testnet masterchain block/);
  await assert.rejects(verifyTestnetReceiptFinality([snapshot]), /requires a complete testnet carry history/);
});
