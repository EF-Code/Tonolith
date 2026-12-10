import { Address, Cell, contractAddress, loadStateInit, type StateInit } from "@ton/core";
import { isDeepStrictEqual } from "node:util";
import { decodeV2Event, decodeV2Message, type AdvanceV2Message, type LegacyOutputCommittedV2Event, type V2Event, type V2Message } from "../../abi/src/messages.js";
import { romRoot } from "../../artifact/src/memory.js";
import { peerRootCell, type PeerDescriptor } from "../../artifact/src/peers.js";
import { routeRoot } from "../../artifact/src/routes.js";
import {
  acknowledgeOutput,
  advance,
  deliverInput,
  dispatchOutput,
  type DeliverInputMessage,
  type V2BatchResult,
  type V2AdvanceRequest,
} from "../../emulator/src/executor.js";
import { batchCommitment, stateHash } from "../../emulator/src/commitments.js";
import type { LegacyOutput, V2State } from "../../emulator/src/model.js";
import { STOP_REASON } from "../../isa/src/constants.js";
import type { Hash256 } from "../../abi/src/messages.js";
import { V2_TRACE_SCHEMA, type MessagePhase, type TraceFrame } from "../../trace/src/schema.js";
import { snapshotTraceState } from "../../trace/src/state.js";
import { decodeV2Activation, decodeV2BootstrapData } from "../../sdk/src/bootstrap.js";
import { countDataCells } from "./resources.js";
import { decodeTonTransaction, readTonTransactionResources } from "./transaction.js";
import type {
  RawAccountSnapshot,
  RawChainSnapshot,
  RawChainSource,
  RawMessageSnapshot,
  RawTransactionSnapshot,
  ReplayEvidence,
  RunResources,
  V2VerificationExpectations,
  VerificationReport,
} from "./types.js";

export async function verifyRunFromSources(
  address: string,
  expectations: V2VerificationExpectations,
  sources: readonly RawChainSource[],
  replay?: ReplayEvidence,
  options: { readonly includeTrace?: boolean } = {},
): Promise<VerificationReport> {
  const local = expectations.network === "local-validator";
  if (sources.length < (local ? 1 : 2)) {
    return incompleteReport(expectations, sources.map((source) => source.id), "at least two independent sources are required");
  }
  const sourceIds = sources.map((source) => source.id);
  if (new Set(sourceIds).size !== sourceIds.length) {
    return incompleteReport(expectations, sourceIds, "independent source identifiers must be distinct");
  }
  const snapshots = await Promise.all(sources.map((source) => source.fetchSnapshot(address)));
  const errors: string[] = [];
  const unresolved: string[] = [];
  const first = snapshots[0];
  if (first === undefined) return incompleteReport(expectations, sourceIds, "no source returned a snapshot");
  for (const [index, snapshot] of snapshots.entries()) {
    if (snapshot.source !== sourceIds[index]) errors.push(`unexpected source identity: ${snapshot.source}`);
    errors.push(...verifySnapshotIdentity(snapshot, expectations));
    errors.push(...verifyHistoryContinuity(snapshot.transactions));
  }
  const { source: _firstSource, ...firstEvidence } = first;
  let providerAgreement = snapshots.length > 1;
  for (const { source, ...evidence } of snapshots.slice(1)) {
    if (!isDeepStrictEqual(evidence, firstEvidence)) {
      providerAgreement = false;
      errors.push(`provider disagreement: ${source}`);
    }
  }

  let replayResult: ReplayResult | undefined;
  const runtime = errors.length === 0 ? runtimeStateInit(first, expectations) : undefined;
  const initialData = runtime?.data;
  const collectTrace = options.includeTrace === true && expectations.network === "testnet" && first.transactions[0]?.transactionBoc !== undefined;
  if (replay !== undefined && initialData != null) {
    errors.push(...verifyReplayConfiguration(replay, expectations, initialData.refs[1]!));
    let peerAddresses: ReadonlyMap<number, string> | undefined;
    try {
      const network = initialData.refs[3]!;
      if (network.refs[0]?.hash().toString("hex") !== expectations.routeRoot.toLowerCase()) {
        errors.push("deployment routes do not match the expected route root");
      }
      peerAddresses = readReplayPeerAddresses(network.refs[1]!, replay.peerIdsByAddress);
    } catch (error) {
      errors.push(`invalid replay peer bindings: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (errors.length === 0 && peerAddresses !== undefined) {
      const history = expectations.bootstrapCodeHash === undefined ? first.transactions
        : first.transactions.slice(first.transactions.findIndex((transaction) => transaction.deploymentStateInitBoc !== undefined) + 1);
      replayResult = replayTransactions(history, replay, expectations, peerAddresses, collectTrace);
      errors.push(...replayResult.errors);
      unresolved.push(...replayResult.unresolved);
      const currentData = firstCell(first.account.dataBoc!);
      // Snapshots without a reported head historically included the deployment data in dataBoc.
      if (first.account.lastTransaction !== undefined || !currentData.equals(initialData)) {
        if (!sameHash(currentData.refs[1]!.hash().toString("hex"), stateHash(replayResult.finalState))) {
          errors.push("replayed final state does not match account data");
        }
      }
    }
  } else if (replay === undefined) {
    unresolved.push("independent emulator replay was not supplied");
  }
  const counters = summarizeTransactions(first.transactions);
  const final = replayResult?.finalState;
  const deployment = deploymentSummary(first.account, first.transactions, runtime);
  const totalFeesNano = sumFees(first.transactions);
  const overall: VerificationReport["overall"] = errors.length > 0 ? "failed" : unresolved.length > 0 ? "incomplete" : "verified";
  const resources = overall === "verified" && first.transactions[0]?.transactionBoc !== undefined && initialData != null
    ? measureResources(first, initialData) : undefined;
  const reportBase: VerificationReport = {
    overall,
    network: expectations.network,
    address: reportAddress(expectations.address),
    sources: sourceIds,
    commitments: {
      programId: expectations.programId,
      runId: expectations.runId,
      romRoot: expectations.romRoot,
      routeRoot: expectations.routeRoot,
      staticCommitment: expectations.staticCommitment,
    },
    providerAgreement,
    acceptedAdvances: counters.acceptedAdvances,
    executedInstructions: replayResult?.executedInstructions ?? 0n,
    deliveredInputs: replayResult?.deliveredInputs ?? counters.deliveredInputs,
    duplicateDeliveries: replayResult?.duplicateDeliveries ?? counters.duplicateDeliveries,
    staleAttempts: counters.staleAttempts,
    stateSnapshotsChecked: replayResult?.stateSnapshotsChecked ?? 0,
    replayedMessageKinds: replayResult?.messageKinds ?? [],
    errors,
    unresolved,
    ...(final === undefined ? {} : { finalStateHash: stateHash(final), finalStatus: final.status, finalPc: final.pc, outputCommitment: final.outputCommitment }),
    ...(totalFeesNano === undefined ? {} : { totalFeesNano }),
    ...(resources === undefined ? {} : { resources }),
  };
  return {
    ...reportBase,
    ...(deployment === undefined ? {} : { deployment }),
    ...(overall === "verified" && collectTrace && replayResult !== undefined && {
      trace: {
        schema: V2_TRACE_SCHEMA,
        evidence: "testnet",
        network: "testnet",
        ...reportBase.commitments,
        coreIds: [replayResult.finalState.config.coreId],
        frames: replayResult.frames,
        unresolved: ["masterchain finality is not part of this verification"],
      },
    }),
  };
}

function measureResources(snapshot: RawChainSnapshot, initialData: Cell): RunResources {
  const headData = firstCell(snapshot.account.dataBoc!);
  const advances: RunResources["advances"] = snapshot.transactions.flatMap((transaction) => {
    if (!transaction.success || transaction.inbound === undefined || parseMessageBody(transaction.inbound).message?.kind !== "advance") return [];
    return [{ hash: transaction.hash, lt: transaction.lt, ...readTonTransactionResources(firstCell(transaction.transactionBoc!)) }];
  });
  return { deploymentData: countDataCells(initialData), accountHeadData: countDataCells(headData), advances };
}

export function verifySnapshotIdentity(snapshot: RawChainSnapshot, expectations: V2VerificationExpectations): string[] {
  const errors: string[] = [];
  if (expectations.bootstrapCodeHash === undefined) {
    errors.push(...verifyAccount(snapshot.account, expectations));
  } else {
    try {
      errors.push(...verifyAccount(snapshot.account, expectations, runtimeStateInit(snapshot, expectations)));
    } catch (error) {
      errors.push(`invalid bootstrap deployment: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (snapshot.network !== expectations.network) errors.push(`network mismatch from ${snapshot.source}`);
  if (snapshot.transactions.length === 0) errors.push(`transaction history is empty from ${snapshot.source}`);
  const head = snapshot.account.lastTransaction;
  const last = snapshot.transactions.at(-1);
  if (head !== undefined && last !== undefined && (!sameHash(head.hash, last.hash) || head.lt !== last.lt)) {
    errors.push(`history does not reach the account head from ${snapshot.source}`);
  }
  if (snapshot.transactionEvidence === "ton-boc" || snapshot.transactions.some((transaction) => transaction.transactionBoc !== undefined)) {
    if (head === undefined) errors.push("raw transaction history is missing the account head");
    errors.push(...verifyRawHistory(snapshot, expectations.address));
  }
  return errors;
}

function verifyRawHistory(snapshot: RawChainSnapshot, address: string): string[] {
  const errors: string[] = [];
  const first = snapshot.transactions[0];
  if (first === undefined) return errors;
  if (first.prevTransactionLt !== "0" || first.prevTransactionHash !== "0".repeat(64)) {
    errors.push("raw transaction history does not start at the account's first transaction");
  }
  const deployments = snapshot.transactions.filter((transaction) => transaction.deploymentStateInitBoc !== undefined);
  if (deployments.length !== 1 || deployments[0]?.success !== true ||
    deployments[0].deploymentStateInitBoc !== snapshot.account.stateInitBoc) {
    errors.push("raw transaction history does not establish a unique successful deployment StateInit");
  }
  for (const { stateDataBoc: _stateDataBoc, ...transaction } of snapshot.transactions) {
    try {
      if (transaction.transactionBoc === undefined) throw new Error("transaction BOC is missing");
      const decoded = decodeTonTransaction(firstCell(transaction.transactionBoc), address);
      if (!isDeepStrictEqual(decoded, transaction)) throw new Error("decoded transaction differs from the snapshot");
    } catch (error) {
      errors.push(`invalid raw transaction ${transaction.hash}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

export function verifyAccount(
  account: RawAccountSnapshot,
  expectations: V2VerificationExpectations,
  activation?: StateInit,
): string[] {
  const errors: string[] = [];
  let expectedAddress: Address | undefined;
  try {
    expectedAddress = Address.parse(expectations.address);
    if (Address.parse(account.address).toRawString() !== expectedAddress.toRawString()) errors.push("account address does not match expected address");
  } catch (error) {
    errors.push(`invalid account address: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (expectedAddress === undefined) return errors;
  if (account.codeBoc === undefined || account.dataBoc === undefined) {
    errors.push("account code/data BOC is missing");
  }
  if (account.codeBoc !== undefined && account.dataBoc !== undefined) {
    try {
      const code = firstCell(account.codeBoc);
      const data = firstCell(account.dataBoc);
      const codeHash = code.hash().toString("hex");
      if (!sameHash(codeHash, expectations.codeHash)) errors.push("code hash mismatch");

      if (account.stateInitBoc === undefined) {
        errors.push("deployment StateInit BOC is missing");
      } else {
        const initCell = firstCell(account.stateInitBoc);
        if (!sameHash(initCell.hash().toString("hex"), expectations.stateInitHash)) errors.push("StateInit hash mismatch");
        const stateInit = loadStateInit(initCell.beginParse());
        const runtime = activation ?? stateInit;
        if (runtime.code == null || runtime.data == null || (expectations.bootstrapCodeHash !== undefined && activation === undefined)) {
          errors.push("StateInit lacks code or data");
        } else {
          const stateInitCodeHash = runtime.code.hash().toString("hex");
          const stateInitDataHash = runtime.data.hash().toString("hex");
          if (!sameHash(stateInitCodeHash, codeHash)) errors.push("StateInit code does not match account code");
          if (!sameHash(stateInitCodeHash, expectations.codeHash)) errors.push("StateInit code hash mismatch");
          if (!sameHash(stateInitDataHash, expectations.dataHash)) errors.push("StateInit data hash mismatch");
          // Only the core-state reference can change after deployment.
          if (runtime.data.refs.length !== 4 || data.refs.length !== 4 || !runtime.data.bits.equals(data.bits) ||
            [0, 2, 3].some((index) => !runtime.data!.refs[index]!.equals(data.refs[index]!))) {
            errors.push("account data hash mismatch in immutable storage");
          }
          const derived = contractAddress(expectedAddress.workChain, stateInit).toRawString();
          if (derived !== expectedAddress.toRawString()) errors.push("StateInit-derived address mismatch");
        }
      }
    } catch (error) {
      errors.push(`invalid account BOC: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

function runtimeStateInit(snapshot: RawChainSnapshot, expectations: V2VerificationExpectations) {
  const init = loadStateInit(firstCell(snapshot.account.stateInitBoc!).beginParse());
  if (expectations.bootstrapCodeHash === undefined) return init;
  if (init.code == null || init.data == null || !sameHash(init.code.hash().toString("hex"), expectations.bootstrapCodeHash)) {
    throw new Error("bootstrap StateInit code does not match expectations");
  }
  const config = decodeV2BootstrapData(init.data);
  if (!sameHash(config.runtimeCodeHash, expectations.codeHash) || !sameHash(config.runId, expectations.runId) ||
    config.coreId !== expectations.coreId) throw new Error("bootstrap StateInit pins a different runtime or core");
  const deployment = snapshot.transactions.find((transaction) => transaction.deploymentStateInitBoc !== undefined);
  const message = deployment?.inbound;
  if (deployment?.success !== true || deployment.transactionBoc === undefined ||
    message?.type !== "internal" || message.source !== config.initializer.toRawString() || message.bodyBoc === undefined) {
    throw new Error("authenticated on-chain activation receipt is missing");
  }
  return decodeV2Activation(firstCell(message.bodyBoc));
}

export function verifyHistoryContinuity(transactions: readonly RawTransactionSnapshot[]): string[] {
  const errors: string[] = [];
  let previous: RawTransactionSnapshot | undefined;
  const seenHashes = new Set<string>();
  for (const transaction of transactions) {
    if (!/^[0-9a-f]{64}$/i.test(transaction.hash)) errors.push("transaction hash is not a 256-bit hexadecimal value");
    if (seenHashes.has(transaction.hash.toLowerCase())) errors.push(`transaction ${transaction.hash} appears more than once`);
    seenHashes.add(transaction.hash.toLowerCase());
    if (!/^\d+$/.test(transaction.lt)) errors.push(`transaction ${transaction.hash} has an invalid logical time`);
    if (previous !== undefined) {
      if (transaction.prevTransactionHash === undefined) errors.push(`history predecessor hash is missing at ${transaction.hash}`);
      else if (transaction.prevTransactionHash.toLowerCase() !== previous.hash.toLowerCase()) errors.push(`history link mismatch at ${transaction.hash}`);
      if (transaction.prevTransactionLt === undefined) errors.push(`history predecessor logical time is missing at ${transaction.hash}`);
      else if (transaction.prevTransactionLt !== previous.lt) errors.push(`history logical-time link mismatch at ${transaction.hash}`);
      if (/^\d+$/.test(transaction.lt) && /^\d+$/.test(previous.lt) && BigInt(transaction.lt) <= BigInt(previous.lt)) {
        errors.push(`history is not strictly ordered at ${transaction.hash}`);
      }
    }
    previous = transaction;
  }
  return errors;
}

export function parseMessageBody(message: RawMessageSnapshot): { readonly message?: V2Message; readonly empty?: true; readonly bounced?: true; readonly error?: string } {
  if (message.bounced === true) return { bounced: true };
  if (message.bodyBoc === undefined) return { error: "message body BOC is missing" };
  try {
    const body = firstCell(message.bodyBoc);
    if (body.equals(Cell.EMPTY)) return { empty: true };
    return { message: decodeV2Message(body) };
  } catch (error) {
    return { error: `invalid v2 message body: ${error instanceof Error ? error.message : String(error)}` };
  }
}

interface ReplayResult {
  readonly finalState: ReplayEvidence["initialState"];
  readonly executedInstructions: bigint;
  readonly errors: readonly string[];
  readonly unresolved: readonly string[];
  readonly deliveredInputs: number;
  readonly duplicateDeliveries: number;
  readonly stateSnapshotsChecked: number;
  readonly messageKinds: readonly string[];
  readonly frames: readonly TraceFrame[];
}

function replayTransactions(
  transactions: readonly RawTransactionSnapshot[],
  evidence: ReplayEvidence,
  expectations: V2VerificationExpectations,
  peerAddresses: ReadonlyMap<number, string>,
  collectTrace: boolean,
): ReplayResult {
  let current = evidence.initialState;
  let executedInstructions = 0n;
  const errors: string[] = [];
  const unresolved: string[] = [];
  const messageKinds = new Set<string>();
  const frames: TraceFrame[] = [];
  let deliveredInputs = 0;
  let duplicateDeliveries = 0;
  let stateSnapshotsChecked = 0;
  for (const transaction of transactions) {
    if (transaction.inbound === undefined) continue;
    const parsed = parseMessageBody(transaction.inbound);
    if (parsed.message === undefined) {
      if (transaction.success && !parsed.empty && !parsed.bounced) errors.push(`successful transaction ${transaction.hash} has an undecodable inbound message`);
      continue;
    }
    const message = parsed.message;
    messageKinds.add(message.kind);
    if (message.runId.toLowerCase() !== expectations.runId.toLowerCase()) {
      errors.push(`run ID mismatch in transaction ${transaction.hash}`);
    }
    if (!transaction.success) continue;
    try {
      const before = current;
      let stateChanged = false;
      let checkedReceipt = false;
      const raw = transaction.transactionBoc !== undefined;
      let instructionWord: number | undefined;
      let phase: MessagePhase = "none";
      let outputId: Hash256 | undefined;
      switch (message.kind) {
        case "advance": {
          const request: V2AdvanceRequest = {
            queryId: message.queryId,
            expectedAdvanceCount: message.expectedAdvanceCount,
            expectedStateHash: message.expectedStateHash,
            maxInstructions: message.maxInstructions,
            maxOutputs: message.maxOutputs,
          };
          const result = advance(current, { rom: evidence.rom }, request);
          const outputError = verifyLegacyOutputs(transaction, message, current.config.coreId, result.legacyOutputs);
          if (outputError !== undefined) errors.push(outputError);
          if (raw) {
            const batchError = verifyAdvanceBatch(transaction, message, current, result);
            if (batchError === undefined) checkedReceipt = true;
            else errors.push(batchError);
            assertEvents(transaction, "outputCommitted", result.outputs.map((output) => ({
              kind: "outputCommitted", queryId: message.queryId, runId: message.runId, outputId: output.outputId,
              sourceCoreId: output.sourceCoreId, destinationCoreId: output.destinationCoreId, epoch: output.sourceEpoch,
              sourcePort: output.sourcePort, destinationPort: output.destinationPort, sequence: output.sequence,
              value: output.value, outputCommitment: result.state.outputCommitment,
            })));
          }
          current = result.state;
          if (collectTrace) {
            if (result.executed === 1) instructionWord = evidence.rom[before.pc] ?? 0;
            outputId = result.outputs[0]?.outputId;
            if (outputId !== undefined || result.legacyOutputs.length > 0) phase = "committed";
          }
          executedInstructions += BigInt(result.executed);
          stateChanged = true;
          break;
        }
        case "dispatchOutput": {
          const dispatch = dispatchOutput(current, {
            queryId: message.queryId,
            expectedStateHash: message.expectedStateHash,
            outputId: message.outputId,
          });
          if (raw) assertOutboundMessage(transaction, peerAddresses.get(dispatch.message.destinationCoreId), {
            kind: "deliverInput", ...dispatch.message, queryId: message.queryId,
          });
          break;
        }
        case "deliverInput": {
          if (transaction.inbound.source === undefined) {
            unresolved.push(`authenticated source-core binding is missing at ${transaction.hash}`);
          } else {
            assertPeerAddress(transaction.inbound.source, message.sourceCoreId, peerAddresses);
          }
          const delivery: DeliverInputMessage = { ...message };
          const result = deliverInput(current, delivery, message.sourceCoreId);
          current = result.state;
          deliveredInputs += 1;
          if (result.duplicate) duplicateDeliveries += 1;
          stateChanged = !result.duplicate;
          phase = "destination-included";
          outputId = message.outputId;
          if (raw) {
            assertOutboundMessage(transaction, transaction.inbound.source, {
              kind: "inputAccepted", ...result.acknowledgement, queryId: message.queryId,
            });
            assertEvents(transaction, "inputCommitted", result.duplicate ? [] : [{
              kind: "inputCommitted", queryId: message.queryId, runId: message.runId, outputId: message.outputId,
              sourceCoreId: message.sourceCoreId, destinationCoreId: message.destinationCoreId,
              epoch: message.destinationEpoch, destinationPort: message.destinationPort, sequence: message.sequence,
              inputCommitment: current.inputCommitment,
            }]);
            checkedReceipt = true;
          } else {
            const acknowledgement = transaction.outbound
              .map((outbound) => parseMessageBody(outbound).message)
              .find((outbound) => outbound?.kind === "inputAccepted" && outbound.outputId === message.outputId);
            if (acknowledgement === undefined) errors.push(`delivery ${transaction.hash} did not emit its acknowledgement`);
          }
          break;
        }
        case "inputAccepted": {
          if (transaction.inbound.source === undefined) {
            unresolved.push(`authenticated destination-core binding is missing at ${transaction.hash}`);
          } else {
            assertPeerAddress(transaction.inbound.source, message.destinationCoreId, peerAddresses);
          }
          const result = acknowledgeOutput(current, { ...message }, message.destinationCoreId);
          current = result.state;
          if (raw) {
            assertEvents(transaction, "outputAcknowledged", result.duplicate ? [] : [{
              kind: "outputAcknowledged", queryId: message.queryId, runId: message.runId, outputId: message.outputId,
              destinationCoreId: message.destinationCoreId, destinationEpoch: message.destinationEpoch,
              outputCommitment: current.outputCommitment,
            }]);
            checkedReceipt = true;
          }
          stateChanged = !result.duplicate;
          phase = "acknowledged";
          outputId = message.outputId;
          break;
        }
        case "topUp":
          break;
      }
      if (stateChanged) {
        if (transaction.stateDataBoc !== undefined) {
          const observed = stateHashFromBoc(transaction.stateDataBoc);
          if (!sameHash(observed, stateHash(current))) errors.push(`state hash mismatch after transaction ${transaction.hash}`);
          else stateSnapshotsChecked += 1;
        } else if (checkedReceipt) {
          stateSnapshotsChecked += 1;
        } else {
          unresolved.push(`post-state BOC is missing at ${transaction.hash}`);
        }
        if (collectTrace) {
          frames.push({
            index: frames.length,
            coreId: before.config.coreId,
            before: snapshotTraceState(before),
            after: snapshotTraceState(current),
            phase,
            transactionHash: transaction.hash,
            ...(instructionWord === undefined ? {} : { instructionWord, opcode: instructionWord >>> 12 }),
            ...(outputId === undefined ? {} : { outputId }),
          });
        }
      }
    } catch (error) {
      errors.push(`replay failed at ${transaction.hash}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    finalState: current,
    executedInstructions,
    errors,
    unresolved,
    deliveredInputs,
    duplicateDeliveries,
    stateSnapshotsChecked,
    messageKinds: [...messageKinds].sort(),
    frames,
  };
}

function assertOutboundMessage(transaction: RawTransactionSnapshot, destination: string | undefined, expected: V2Message): void {
  const outputs = transaction.outbound.flatMap((outbound) => {
    if (outbound.type !== "internal") return [];
    const message = parseMessageBody(outbound).message;
    return message?.kind === expected.kind ? [{ message, destination: outbound.destination }] : [];
  });
  if (destination === undefined || !isDeepStrictEqual(outputs, [{ message: expected, destination }])) {
    throw new Error(`outbound ${expected.kind} does not match the routed message`);
  }
}

function readEvents(transaction: RawTransactionSnapshot): V2Event[] {
  return transaction.outbound.flatMap((outbound) => {
    if (outbound.type !== "external-out" || outbound.bodyBoc === undefined) return [];
    try {
      return [decodeV2Event(firstCell(outbound.bodyBoc))];
    } catch {
      return [];
    }
  });
}

function assertEvents(transaction: RawTransactionSnapshot, kind: V2Event["kind"], expected: readonly V2Event[]): void {
  if (!isDeepStrictEqual(readEvents(transaction).filter((event) => event.kind === kind), expected)) {
    throw new Error(`outbound ${kind} event does not match replay`);
  }
}

/** Match the contract's batch log against an independently replayed advance. */
export function verifyAdvanceBatch(
  transaction: RawTransactionSnapshot,
  message: AdvanceV2Message,
  previous: V2State,
  result: V2BatchResult,
): string | undefined {
  const batches = readEvents(transaction).filter((event) => event.kind === "batchAdvanced");
  // The deployed single-step profile uses requestLimit when its only step emits an output.
  const stopReason = previous.config.maxStepsPerAdvance === 1 && result.stopReason === STOP_REASON.outputEventLimit
    ? STOP_REASON.requestLimit : result.stopReason;
  const commitmentFields = {
    previousStateHash: result.previousStateHash,
    nextStateHash: result.nextStateHash,
    startInstructionCount: previous.instructionCount,
    endInstructionCount: result.state.instructionCount,
    stepsExecuted: result.executed,
    outputsProduced: result.legacyOutputs.length + result.outputs.length,
    stopReason,
  };
  const expected = {
    kind: "batchAdvanced",
    queryId: message.queryId,
    runId: message.runId,
    coreId: previous.config.coreId,
    advanceCount: result.state.advanceCount,
    epoch: result.state.epoch,
    ...commitmentFields,
    batchCommitment: batchCommitment({ ...commitmentFields, traceCommitment: result.traceCommitment }),
    finalPc: result.state.pc,
    finalStatus: result.state.status,
  };
  return batches.length === 1 && isDeepStrictEqual(batches[0], expected)
    ? undefined : `batch advance event differs from replay at ${transaction.hash}`;
}

function verifyReplayConfiguration(replay: ReplayEvidence, expectations: V2VerificationExpectations, initialCore: Cell): string[] {
  const errors: string[] = [];
  const config = replay.initialState.config;
  if (!sameHash(config.runId, expectations.runId)) errors.push("replay run ID does not match expectations");
  if (!sameHash(config.programId, expectations.programId)) errors.push("replay program ID does not match expectations");
  if (!sameHash(config.romRoot, expectations.romRoot)) errors.push("replay ROM root does not match expectations");
  if (!sameHash(config.routeRoot, expectations.routeRoot)) errors.push("replay route root does not match expectations");
  if (!sameHash(config.staticCommitment, expectations.staticCommitment)) errors.push("replay static commitment does not match expectations");
  if (expectations.coreId !== undefined && config.coreId !== expectations.coreId) errors.push("replay core ID does not match expectations");
  if (expectations.maxStepsPerAdvance !== undefined && config.maxStepsPerAdvance !== expectations.maxStepsPerAdvance) {
    errors.push("replay max-steps limit does not match expectations");
  }
  try {
    if (!sameHash(initialCore.hash().toString("hex"), stateHash(replay.initialState))) {
      errors.push("replay initial state does not match deployment StateInit");
    }
  } catch (error) {
    errors.push(`invalid replay initial state: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (replay.rom.length === 0) errors.push("replay ROM is empty");
    else if (!sameHash(romRoot(replay.rom), expectations.romRoot)) errors.push("replay ROM content does not match expectations");
  } catch (error) {
    errors.push(`invalid replay ROM: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (!sameHash(routeRoot(config.routes), expectations.routeRoot)) errors.push("replay routes do not match the expected route root");
  } catch (error) {
    errors.push(`invalid replay routes: ${error instanceof Error ? error.message : String(error)}`);
  }
  return errors;
}

function verifyLegacyOutputs(
  transaction: RawTransactionSnapshot,
  advanceMessage: Extract<V2Message, { kind: "advance" }>,
  coreId: number,
  expected: readonly LegacyOutput[],
): string | undefined {
  const observed: LegacyOutputCommittedV2Event[] = [];
  for (const outbound of transaction.outbound) {
    if (outbound.bodyBoc === undefined) continue;
    try {
      const event = decodeV2Event(firstCell(outbound.bodyBoc));
      if (event.kind === "legacyOutputCommitted") observed.push(event);
    } catch {
      // Outbound transactions can also contain internal messages and refunds.
    }
  }
  if (observed.length !== expected.length || observed.some((event, index) => {
    const output = expected[index]!;
    return event.queryId !== advanceMessage.queryId || event.runId !== advanceMessage.runId || event.coreId !== coreId ||
      event.outputIndex !== output.outputIndex || event.instructionCount !== output.instructionCount ||
      event.value !== output.value || event.outputCommitment !== output.outputCommitment;
  })) return `legacy output events differ from replay at ${transaction.hash}`;
  return undefined;
}

function readReplayPeerAddresses(
  root: Cell,
  supplied: ReplayEvidence["peerIdsByAddress"] = {},
): ReadonlyMap<number, string> {
  const peers: PeerDescriptor[] = [];
  for (const page of root.refs) {
    for (const cell of page.refs) {
      const peer = cell.beginParse();
      peer.skip(32); // The canonical root comparison also checks the domain.
      peers.push({ coreId: peer.loadUint(16), address: peer.loadAddress().toRawString() });
    }
  }
  if (!root.equals(peerRootCell(peers))) throw new Error("deployment peer table is noncanonical");
  const addresses = new Map(peers.map((peer) => [peer.coreId, peer.address]));
  for (const [address, coreId] of Object.entries(supplied)) assertPeerAddress(address, coreId, addresses);
  return addresses;
}

function assertPeerAddress(address: string, coreId: number, addresses: ReadonlyMap<number, string>): void {
  if (Address.parse(address).toRawString() !== addresses.get(coreId)) {
    throw new Error(`sender does not match deployment peer ${coreId}`);
  }
}

function stateHashFromBoc(boc: string): Hash256 {
  return firstCell(boc).hash().toString("hex");
}

function sameHash(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function firstCell(boc: string): Cell {
  const cells = Cell.fromBoc(Buffer.from(boc, "base64"));
  const cell = cells[0];
  if (cells.length !== 1 || cell === undefined) throw new Error("BOC must contain exactly one root cell");
  return cell;
}

function deploymentSummary(account: RawAccountSnapshot, transactions: readonly RawTransactionSnapshot[], runtime?: StateInit): VerificationReport["deployment"] {
  if (account.stateInitBoc === undefined) return undefined;
  try {
    const init = firstCell(account.stateInitBoc);
    const state = runtime ?? loadStateInit(init.beginParse());
    const stateInitHash = init.hash().toString("hex");
    const codeHash = state.code === null || state.code === undefined ? undefined : state.code.hash().toString("hex");
    const dataHash = state.data === null || state.data === undefined ? undefined : state.data.hash().toString("hex");
    const transaction = transactions.find((item) => item.deploymentStateInitBoc === account.stateInitBoc);
    return {
      stateInitHash,
      ...(transaction === undefined ? {} : { transactionHash: transaction.hash, transactionLt: transaction.lt }),
      ...(codeHash === undefined ? {} : { codeHash }),
      ...(dataHash === undefined ? {} : { dataHash }),
    };
  } catch {
    return undefined;
  }
}

function reportAddress(value: string): string {
  try {
    return Address.parse(value).toRawString();
  } catch {
    return value;
  }
}

function summarizeTransactions(transactions: readonly RawTransactionSnapshot[]): { acceptedAdvances: number; deliveredInputs: number; duplicateDeliveries: number; staleAttempts: number } {
  let acceptedAdvances = 0;
  let deliveredInputs = 0;
  let duplicateDeliveries = 0;
  let staleAttempts = 0;
  for (const transaction of transactions) {
    const parsed = transaction.inbound === undefined ? undefined : parseMessageBody(transaction.inbound).message;
    if (parsed?.kind === "advance") {
      if (transaction.success) acceptedAdvances += 1;
      else if (transaction.exitCode === 120) staleAttempts += 1;
    }
    if (parsed?.kind === "deliverInput" && transaction.success) deliveredInputs += 1;
    if (parsed?.kind === "deliverInput" && transaction.success && transaction.outbound.some((message) => parseMessageBody(message).message?.kind === "inputAccepted")) {
      duplicateDeliveries += transaction.outbound.filter((message) => parseMessageBody(message).message?.kind === "inputAccepted").length > 1 ? 1 : 0;
    }
  }
  return { acceptedAdvances, deliveredInputs, duplicateDeliveries, staleAttempts };
}

function sumFees(transactions: readonly RawTransactionSnapshot[]): string | undefined {
  let total = 0n;
  let found = false;
  for (const transaction of transactions) {
    if (transaction.feesNano === undefined) continue;
    total += BigInt(transaction.feesNano);
    found = true;
  }
  return found ? total.toString() : undefined;
}

function incompleteReport(expectations: V2VerificationExpectations, sources: readonly string[], reason: string): VerificationReport {
  return {
    overall: "incomplete",
    network: expectations.network,
    address: expectations.address,
    sources,
    commitments: {
      programId: expectations.programId,
      runId: expectations.runId,
      romRoot: expectations.romRoot,
      routeRoot: expectations.routeRoot,
      staticCommitment: expectations.staticCommitment,
    },
    providerAgreement: false,
    acceptedAdvances: 0,
    executedInstructions: 0n,
    deliveredInputs: 0,
    duplicateDeliveries: 0,
    staleAttempts: 0,
    stateSnapshotsChecked: 0,
    replayedMessageKinds: [],
    errors: [],
    unresolved: [reason],
  };
}
