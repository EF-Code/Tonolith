#!/usr/bin/env node
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Cell } from "@ton/core";
import { buildArtifact, canonicalJson, verifyArtifact, type ArtifactBundle } from "../packages/artifact/src/manifest.js";
import { runArtifact } from "../packages/benchmarks/src/runner.js";
import { advance } from "../packages/emulator/src/executor.js";
import { stateHash } from "../packages/emulator/src/commitments.js";
import { createInitialState, type InputRecord, type V2State } from "../packages/emulator/src/model.js";
import { STATUS } from "../packages/isa/src/constants.js";
import { loadArtifactDirectory } from "../packages/sdk/src/node.js";
import { buildV2StateInitFromArtifact } from "../packages/sdk/src/stateinit.js";
import { createToncenterTestnetKeeperProvider, runKeeperOnce } from "../packages/keeper/src/index.js";
import type { KeeperCoreConfig, KeeperCoreObservation } from "../packages/keeper/src/types.js";
import { decodeTrace, encodeTrace, V2_TRACE_SCHEMA } from "../packages/trace/src/index.js";
import { createTestnetHistorySource, verifyRunFromSources, type RawChainSnapshot, type ReplayEvidence, type TestnetHistoryProvider, type V2VerificationExpectations } from "../packages/verifier/src/index.js";

export interface CliIo {
  readonly stdout: (value: string) => void;
  readonly stderr: (value: string) => void;
}

const defaultIo: CliIo = { stdout: (value) => console.log(value), stderr: (value) => console.error(value) };

export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  try {
    const [command, ...rest] = argv;
    if (command === undefined) return usage(io, 2);
    switch (command) {
      case "assemble": return await assembleCommand(rest, io);
      case "inspect": return await inspectCommand(rest, io);
      case "verify-artifact": return await verifyArtifactCommand(rest, io);
      case "run": return await runCommand(rest, io);
      case "derive-address": return await deriveAddressCommand(rest, io);
      case "deploy-plan": return await deployPlanCommand(rest, io);
      case "capture-testnet": return await captureTestnetCommand(rest, io);
      case "verify-testnet": return await verifyTestnetCommand(rest, io);
      case "verify-run": return await verifyRunCommand(rest, io);
      case "replay": return await replayCommand(rest, io);
      case "trace": return await traceCommand(rest, io);
      case "keeper": return await keeperCommand(rest, io);
      case "benchmark": return await benchmarkCommand(rest, io);
      default: return usage(io, 2, `unknown command ${command}`);
    }
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function assembleCommand(args: readonly string[], io: CliIo): Promise<number> {
  const sourcePath = args[0];
  const out = option(args, "--out");
  if (sourcePath === undefined || out === undefined) return usage(io, 2, "assemble requires <entry.tasm> --out <artifact-dir>");
  const source = await readFile(resolve(sourcePath), "utf8");
  const artifact = buildArtifact(source, {
    name: basename(sourcePath, extname(sourcePath)),
    fileName: basename(sourcePath),
    compiler: { name: "tonolith-assembler", version: "2.0.0", gitCommit: "0".repeat(40), node: process.version },
  });
  await writeArtifactDirectory(resolve(out), artifact);
  io.stdout(json({ command: "assemble", artifactDir: resolve(out), manifest: artifact.manifest }));
  return 0;
}

async function inspectCommand(args: readonly string[], io: CliIo): Promise<number> {
  const target = args[0];
  if (target === undefined) return usage(io, 2, "inspect requires <artifact-or-boc>");
  const targetPath = resolve(target);
  const targetStat = await stat(targetPath);
  if (targetStat.isDirectory()) {
    const artifact = await loadArtifactDirectory(targetPath);
    io.stdout(json({ command: "inspect", kind: "artifact", manifest: artifact.manifest, files: Object.keys(artifact.files).sort() }));
    return 0;
  }
  const cell = firstCell(await readFile(targetPath));
  io.stdout(json({ command: "inspect", kind: "boc", hash: cell.hash().toString("hex"), refs: cell.refs.length, bits: cell.bits.length }));
  return 0;
}

async function verifyArtifactCommand(args: readonly string[], io: CliIo): Promise<number> {
  const directory = args[0];
  if (directory === undefined) return usage(io, 2, "verify-artifact requires <artifact-dir>");
  try {
    const artifact = await loadArtifactDirectory(directory);
    const report = verifyArtifact(artifact);
    io.stdout(json({ command: "verify-artifact", ...report }));
    return report.valid ? 0 : 1;
  } catch (error) {
    io.stdout(json({ command: "verify-artifact", valid: false, errors: [error instanceof Error ? error.message : String(error)] }));
    return 1;
  }
}

async function runCommand(args: readonly string[], io: CliIo): Promise<number> {
  const artifactDir = args[0];
  if (artifactDir === undefined) return usage(io, 2, "run requires <artifact-dir> [--max-instructions <count>] [--trace <file>]");
  const artifact = await loadArtifactDirectory(artifactDir);
  const tracePath = option(args, "--trace");
  const limit = option(args, "--max-instructions");
  if ((args.includes("--trace") && tracePath === undefined) || (args.includes("--max-instructions") && limit === undefined)) {
    return usage(io, 2, "run options require a value");
  }
  const { frames, ...result } = runArtifact(artifact, limit === undefined ? undefined : Number(limit));
  const { runId, coreId, programId, romRoot, routeRoot, staticCommitment } = artifact.manifest;
  if (tracePath !== undefined) {
    const trace = encodeTrace({
      schema: V2_TRACE_SCHEMA,
      evidence: result.evidence,
      network: "local",
      runId,
      coreIds: [coreId],
      programId,
      romRoot,
      routeRoot,
      staticCommitment,
      frames,
      unresolved: [],
    });
    await writeFile(resolve(tracePath), `${trace}\n`, "utf8");
  }
  io.stdout(json({ command: "run", ...result, tracePath }));
  return result.finalStatus === STATUS.halted ? 0 : 1;
}

async function deriveAddressCommand(args: readonly string[], io: CliIo): Promise<number> {
  const directory = args[0];
  const network = option(args, "--network");
  const codePath = option(args, "--code") ?? option(args, "--code-boc");
  if (directory === undefined || network === undefined || codePath === undefined) return usage(io, 2, "derive-address requires <artifact-dir> --network testnet --code <acton-build.json|code.boc>");
  assertTestnet(network);
  const artifact = await loadArtifactDirectory(directory);
  const code = await loadContractCode(codePath);
  const result = buildV2StateInitFromArtifact(code, artifact);
  io.stdout(json({ command: "derive-address", network, address: result.address.toString({ testOnly: true }), rawAddress: result.address.toRawString(), codeHash: result.codeHash, dataHash: result.dataHash, stateInitHash: result.stateInitHash, staticCommitment: result.staticCommitment, initialStateHash: result.initialStateHash }));
  return 0;
}

async function deployPlanCommand(args: readonly string[], io: CliIo): Promise<number> {
  const runPath = args[0];
  const network = option(args, "--network");
  if (runPath === undefined || network === undefined) return usage(io, 2, "deploy-plan requires <run.json> --network testnet");
  assertTestnet(network);
  const run = await readJson<DeployRunConfig>(runPath);
  const artifact = await loadArtifactDirectory(run.artifactDir);
  const code = await loadContractCode(run.codeBoc);
  const stateInit = buildV2StateInitFromArtifact(code, artifact, run.workchain ?? 0);
  io.stdout(json({
    command: "deploy-plan",
    network,
    address: stateInit.address.toString({ testOnly: true }),
    rawAddress: stateInit.address.toRawString(),
    codeHash: stateInit.codeHash,
    dataHash: stateInit.dataHash,
    stateInitHash: stateInit.stateInitHash,
    initialStateHash: stateInit.initialStateHash,
    requiredBalanceNano: run.requiredBalanceNano ?? "500000000",
    actions: ["fund deployment wallet", "submit StateInit", "wait for inclusion", "wait for masterchain-referenced finality", "verify account commitments"],
    broadcast: false,
  }));
  return 0;
}

async function captureTestnetCommand(args: readonly string[], io: CliIo): Promise<number> {
  const address = args[0];
  const provider = option(args, "--provider");
  if (address === undefined || (provider !== "toncenter" && provider !== "tonapi")) {
    return usage(io, 2, "capture-testnet requires <address> --provider toncenter|tonapi");
  }
  io.stdout(json(await testnetHistorySource(provider).fetchSnapshot(address)));
  return 0;
}

async function verifyTestnetCommand(args: readonly string[], io: CliIo): Promise<number> {
  const directory = args[0];
  const codePath = option(args, "--code");
  const tracePath = option(args, "--trace");
  if (directory === undefined || codePath === undefined || (args.includes("--trace") && tracePath === undefined)) {
    return usage(io, 2, "verify-testnet requires <artifact-dir> --code <acton-build.json|code.boc> [--trace <file>]");
  }
  const { trace, ...report } = await verifyTestnetArtifact(directory, codePath, tracePath !== undefined);
  if (tracePath !== undefined && trace !== undefined) {
    await writeFile(resolve(tracePath), `${encodeTrace(trace)}\n`, "utf8");
    io.stdout(json({ ...report, tracePath }));
  } else {
    io.stdout(json(report));
  }
  return report.overall === "verified" ? 0 : 1;
}

async function verifyTestnetArtifact(directory: string, codePath: string, includeTrace = false) {
  const [artifact, code] = await Promise.all([loadArtifactDirectory(directory), loadContractCode(codePath)]);
  const { address, codeHash, dataHash, stateInitHash, initialState } = buildV2StateInitFromArtifact(code, artifact);
  const { programId, runId, romRoot, routeRoot, staticCommitment, coreId } = artifact.manifest;
  const expectations = {
    network: "testnet", address: address.toRawString(), codeHash, dataHash, stateInitHash,
    programId, runId, romRoot, routeRoot, staticCommitment, coreId, maxStepsPerAdvance: artifact.limits.maxStepsPerAdvance,
  };
  return verifyRunFromSources(expectations.address, expectations, [
    testnetHistorySource("toncenter"), testnetHistorySource("tonapi"),
  ], { initialState, rom: artifact.assembly.words }, { includeTrace });
}

function testnetHistorySource(provider: TestnetHistoryProvider) {
  return createTestnetHistorySource(provider, {
    apiKey: provider === "toncenter" ? process.env.TONCENTER_API_KEY : process.env.TONAPI_KEY,
  });
}

async function verifyRunCommand(args: readonly string[], io: CliIo): Promise<number> {
  const manifestPath = args[0];
  const network = option(args, "--network");
  if (manifestPath === undefined || network === undefined) return usage(io, 2, "verify-run requires <run-manifest.json> --network testnet");
  assertTestnet(network);
  const manifest = await readJson<RunManifest>(manifestPath);
  const sources = manifest.sources.map((source) => ({ id: source.id, fetchSnapshot: async () => readJson<RawChainSnapshot>(source.snapshot) }));
  const replay = manifest.replay === undefined ? undefined : deserializeReplay(manifest.replay);
  const report = await verifyRunFromSources(manifest.address, manifest.expectations, sources, replay);
  io.stdout(json(report));
  return report.overall === "verified" ? 0 : 1;
}

async function replayCommand(args: readonly string[], io: CliIo): Promise<number> {
  const manifestPath = args[0];
  const network = option(args, "--network");
  if (manifestPath === undefined || network === undefined) return usage(io, 2, "replay requires <run-manifest.json> --network testnet");
  assertTestnet(network);
  const manifest = await readJson<RunManifest>(manifestPath);
  if (manifest.replay === undefined) return incompleteNetworkCommand("replay", io, "run manifest does not contain independent replay evidence");
  const sources = manifest.sources.map((source) => ({ id: source.id, fetchSnapshot: async () => readJson<RawChainSnapshot>(source.snapshot) }));
  const report = await verifyRunFromSources(manifest.address, manifest.expectations, sources, deserializeReplay(manifest.replay));
  io.stdout(json({ command: "replay", ...report }));
  return report.overall === "verified" ? 0 : 1;
}

async function traceCommand(args: readonly string[], io: CliIo): Promise<number> {
  const address = args[0];
  const format = option(args, "--format");
  const input = option(args, "--input");
  if (address === undefined || format === undefined || !["text", "json", "ndjson"].includes(format)) return usage(io, 2, "trace requires <address> --format text|json|ndjson --input <trace.json>");
  if (input === undefined) return incompleteNetworkCommand("trace", io, `no raw trace supplied for ${address}`);
  const trace = decodeTrace(await readFile(resolve(input), "utf8"));
  if (format === "text") io.stdout(formatTraceText(trace));
  else if (format === "json") io.stdout(json(trace));
  else io.stdout(formatNdjson(trace));
  return 0;
}

async function keeperCommand(args: readonly string[], io: CliIo): Promise<number> {
  if (args[0] !== "run" || args[1] === undefined) return usage(io, 2, "keeper run requires <config>");
  const encoded = await readJson<KeeperConfigFileJson>(args[1]);
  const config: KeeperCoreConfig = {
    ...encoded.core,
    advanceValueNano: BigInt(encoded.core.advanceValueNano),
    dispatchValueNano: BigInt(encoded.core.dispatchValueNano),
  };
  assertTestnet(config.network);
  const { observation } = encoded;
  if ((observation !== undefined && encoded.provider !== undefined) || (observation === undefined && encoded.provider !== "toncenter")) {
    return usage(io, 2, "keeper config requires either an observation or the toncenter provider");
  }
  const provider = observation === undefined
    ? createToncenterTestnetKeeperProvider({ apiKey: process.env.TONCENTER_API_KEY })
    : { id: "snapshot", readCore: async () => ({
      ...observation,
      advanceCount: BigInt(observation.advanceCount),
      inputCount: BigInt(observation.inputCount),
    }) };
  const result = await runKeeperOnce(config, provider, undefined, BigInt(encoded.queryId ?? "0"));
  io.stdout(json({ command: "keeper run", mode: "read-only", ...result }));
  return result.errors.length === 0 ? 0 : 1;
}

async function benchmarkCommand(args: readonly string[], io: CliIo): Promise<number> {
  const mode = args[0];
  const artifactPath = args[1];
  if (mode !== "local" && mode !== "testnet") return usage(io, 2, "benchmark requires local|testnet <artifact-or-deployment>");
  if (artifactPath === undefined) return usage(io, 2, "benchmark requires an artifact or deployment record");
  if (mode === "testnet") {
    const codePath = option(args, "--code");
    if (codePath === undefined) return incompleteNetworkCommand("benchmark testnet", io, "an artifact directory and --code <acton-build.json|code.boc> are required");
    const report = await verifyTestnetArtifact(artifactPath, codePath);
    if (report.overall === "verified" && report.resources?.advances.length === 0) {
      return incompleteNetworkCommand("benchmark testnet", io, "the verified history has no accepted advances to measure");
    }
    io.stdout(json({ command: "benchmark testnet", ...report }));
    return report.overall === "verified" ? 0 : 1;
  }
  const artifact = await loadArtifactDirectory(artifactPath);
  const state = artifactToInitialState(artifact);
  const result = advance(state, { rom: artifact.assembly.words }, {
    expectedAdvanceCount: 0n,
    expectedStateHash: stateHash(state),
    maxInstructions: artifact.limits.maxStepsPerAdvance,
    maxOutputs: artifact.limits.maxOutputsPerAdvance,
  });
  io.stdout(json({ command: "benchmark local", artifact: artifact.manifest.name, executed: result.executed, requestedMaxInstructions: artifact.limits.maxStepsPerAdvance, requestedMaxOutputs: artifact.limits.maxOutputsPerAdvance, stopReason: result.stopReason, stateHash: stateHash(result.state) }));
  return 0;
}

function artifactToInitialState(artifact: ArtifactBundle) {
  const state = createInitialState({
    runId: artifact.manifest.runId,
    coreId: artifact.manifest.coreId,
    programId: artifact.manifest.programId,
    romRoot: artifact.manifest.romRoot,
    initialRamRoot: artifact.manifest.initialRamRoot,
    routeRoot: artifact.manifest.routeRoot,
    staticCommitment: artifact.manifest.staticCommitment,
    routes: artifact.routes,
    requiredInputs: [],
    maxStepsPerAdvance: artifact.limits.maxStepsPerAdvance,
  }, artifact.manifest.entryPc);
  state.ram = artifact.assembly.ram.slice();
  return state;
}

function deserializeReplay(value: RunManifest["replay"]): ReplayEvidence | undefined {
  if (value === undefined) return undefined;
  const initial = value.initialState;
  return {
    rom: value.rom,
    ...(value.peerIdsByAddress === undefined ? {} : { peerIdsByAddress: value.peerIdsByAddress }),
    initialState: {
      ...initial,
      advanceCount: BigInt(initial.advanceCount),
      acceptedMessageCount: BigInt(initial.acceptedMessageCount),
      instructionCount: BigInt(initial.instructionCount),
      outputCount: BigInt(initial.outputCount),
      inputCount: BigInt(initial.inputCount),
      epoch: BigInt(initial.epoch),
      ram: Uint8Array.from(initial.ram),
      registers: [...initial.registers],
      nextOutputSequence: [...initial.nextOutputSequence],
      inbox: initial.inbox.map((record) => ({ ...record, sourceEpoch: BigInt(record.sourceEpoch), destinationEpoch: BigInt(record.destinationEpoch), sourceInstructionCount: BigInt(record.sourceInstructionCount) })),
      outbox: initial.outbox.map((record) => ({ ...record, sourceEpoch: BigInt(record.sourceEpoch), destinationEpoch: BigInt(record.destinationEpoch), sourceInstructionCount: BigInt(record.sourceInstructionCount) })),
    },
  };
}

interface DeployRunConfig { readonly artifactDir: string; readonly codeBoc: string; readonly workchain?: number; readonly requiredBalanceNano?: string; }
interface RunManifest {
  readonly address: string;
  readonly expectations: V2VerificationExpectations;
  readonly sources: readonly { readonly id: string; readonly snapshot: string }[];
  readonly replay?: Omit<ReplayEvidence, "initialState"> & { readonly initialState: ReplayStateJson };
}
interface KeeperConfigFileJson {
  readonly core: Omit<KeeperCoreConfig, "advanceValueNano" | "dispatchValueNano"> & { readonly advanceValueNano: string | number; readonly dispatchValueNano: string | number };
  readonly observation?: Omit<KeeperCoreObservation, "advanceCount" | "inputCount"> & { readonly advanceCount: string | number; readonly inputCount: string | number };
  readonly provider?: "toncenter";
  readonly queryId?: string;
}

interface ReplayRecordJson extends Omit<InputRecord, "sourceEpoch" | "destinationEpoch" | "sourceInstructionCount"> {
  readonly sourceEpoch: string;
  readonly destinationEpoch: string;
  readonly sourceInstructionCount: string;
}

interface ReplayStateJson extends Omit<V2State, "advanceCount" | "acceptedMessageCount" | "instructionCount" | "outputCount" | "inputCount" | "epoch" | "ram" | "inbox" | "outbox"> {
  readonly advanceCount: string;
  readonly acceptedMessageCount: string;
  readonly instructionCount: string;
  readonly outputCount: string;
  readonly inputCount: string;
  readonly epoch: string;
  readonly ram: readonly number[];
  readonly inbox: readonly ReplayRecordJson[];
  readonly outbox: readonly ReplayRecordJson[];
}

function firstCell(value: Buffer): Cell {
  const cell = Cell.fromBoc(value)[0];
  if (cell === undefined) throw new Error("BOC did not contain a root cell");
  return cell;
}

async function loadContractCode(path: string): Promise<Cell> {
  const contents = await readFile(resolve(path));
  const text = contents.toString("utf8").trimStart();
  if (!text.startsWith("{")) return firstCell(contents);

  const build = JSON.parse(text) as { readonly code_boc64?: unknown; readonly hash?: unknown };
  if (typeof build.code_boc64 !== "string" || typeof build.hash !== "string" || !/^[0-9a-f]{64}$/i.test(build.hash)) {
    throw new Error("Acton build JSON must contain code_boc64 and a hexadecimal code hash");
  }
  const code = firstCell(Buffer.from(build.code_boc64, "base64"));
  if (code.hash().toString("hex") !== build.hash.toLowerCase()) throw new Error("Acton build code hash mismatch");
  return code;
}

async function writeArtifactDirectory(directory: string, artifact: ArtifactBundle): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const [name, content] of Object.entries(artifact.files)) await writeFile(join(directory, name), content, "utf8");
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(resolve(path), "utf8")) as T;
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function assertTestnet(network: string): void {
  if (network !== "testnet") throw new Error("Tonolith v2 CLI is restricted to TON testnet during this release");
}

function incompleteNetworkCommand(command: string, io: CliIo, reason = "a configured raw-chain provider is required"): number {
  io.stdout(json({ command, overall: "incomplete", network: "testnet", unresolved: [reason], broadcast: false }));
  return 1;
}

function formatTraceText(value: unknown): string {
  if (!Array.isArray(value)) return JSON.stringify(value, null, 2);
  return value.map((entry, index) => `${String(index).padStart(4, "0")} ${JSON.stringify(entry)}`).join("\n");
}

function formatNdjson(value: unknown): string {
  return Array.isArray(value) ? value.map((entry) => JSON.stringify(entry)).join("\n") : JSON.stringify(value);
}

function json(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => typeof entry === "bigint" ? entry.toString() : entry, 2);
}

function usage(io: CliIo, code: number, message?: string): number {
  if (message !== undefined) io.stderr(message);
  io.stderr("usage: tonolith <assemble|inspect|verify-artifact|run|derive-address|deploy-plan|capture-testnet|verify-testnet|replay|verify-run|trace|keeper|benchmark> ...");
  return code;
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2));
