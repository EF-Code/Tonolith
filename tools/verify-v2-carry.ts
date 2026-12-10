#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { Address, Cell } from "@ton/core";
import { buildV2CarryDeployment } from "../packages/sdk/src/carry.js";
import { verifyTestnetReceiptFinality, verifyV2CarryHistory, type RawChainSnapshot } from "../packages/verifier/src/index.js";

export interface CarryEvidenceFile {
  readonly descriptor: {
    readonly bootstrapCode: string;
    readonly runtimeCode: string;
    readonly initializer: string;
    readonly runSalt: string;
    readonly lowSource: string;
    readonly highSource: string;
  };
  readonly network: "testnet" | "local-validator";
  readonly evidence: readonly (readonly RawChainSnapshot[])[];
}

export async function verifyCarryEvidence(input: CarryEvidenceFile) {
  const { descriptor, network, evidence } = input;
  if (network !== "testnet" && network !== "local-validator") throw new Error("invalid carry evidence network");
  if (network === "testnet") {
    for (const snapshots of evidence) {
      const ids = snapshots.map((snapshot) => snapshot.source).sort();
      if (ids.length !== 2 || ids[0] !== "tonapi-testnet" || ids[1] !== "toncenter-testnet") {
        throw new Error("testnet carry evidence needs captures from TONCenter and TonAPI for both cores");
      }
    }
  }
  const plan = buildV2CarryDeployment({
    ...descriptor,
    bootstrapCode: Cell.fromBase64(descriptor.bootstrapCode),
    runtimeCode: Cell.fromBase64(descriptor.runtimeCode),
    initializer: Address.parse(descriptor.initializer),
  });
  const report = await verifyV2CarryHistory(plan, network, evidence);
  if (network === "local-validator" || !report.verified) return report;
  const finality = await verifyTestnetReceiptFinality(evidence.map((snapshots) => snapshots[0]!), {
    tonCenterKey: process.env.TONCENTER_API_KEY,
    tonApiKey: process.env.TONAPI_KEY,
  });
  return { ...report, finality };
}

if (import.meta.main) {
  try {
    const path = process.argv[2];
    if (path === undefined) throw new Error("usage: verify-v2-carry <carry-evidence.json>");
    const input = JSON.parse(await readFile(path, "utf8")) as CarryEvidenceFile;
    const report = await verifyCarryEvidence(input);
    console.log(JSON.stringify(report, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2));
    process.exitCode = report.verified ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
