import type { Cell } from "@ton/core";
import type { Hash256 } from "../../abi/src/messages.js";
import type { TonolithTraceV2 } from "../../trace/src/schema.js";

export interface RawAccountSnapshot {
  readonly address: string;
  readonly balanceNano?: string;
  readonly codeBoc?: string;
  /** Account storage at the snapshot head. Older fixtures may carry the deployment data here. */
  readonly dataBoc?: string;
  readonly stateInitBoc?: string;
  readonly lastTransaction?: { readonly hash: string; readonly lt: string };
}

export interface RawMessageSnapshot {
  readonly direction: "in" | "out";
  readonly type?: "internal" | "external-in" | "external-out";
  readonly source?: string;
  readonly destination?: string;
  readonly valueNano?: string;
  readonly bodyBoc?: string;
  readonly bounced?: boolean;
}

export interface RawTransactionSnapshot {
  readonly hash: string;
  readonly lt: string;
  readonly prevTransactionHash?: string;
  readonly prevTransactionLt?: string;
  readonly success: boolean;
  readonly exitCode?: number;
  readonly gasUsed?: string;
  readonly inbound?: RawMessageSnapshot;
  readonly outbound: readonly RawMessageSnapshot[];
  readonly stateDataBoc?: string;
  readonly deploymentStateInitBoc?: string;
  readonly feesNano?: string;
  readonly transactionBoc?: string;
}

export interface RawChainSnapshot {
  readonly source: string;
  readonly network: string;
  readonly transactionEvidence?: "ton-boc";
  readonly account: RawAccountSnapshot;
  readonly transactions: readonly RawTransactionSnapshot[];
}

export interface RawChainSource {
  readonly id: string;
  fetchSnapshot(address: string): Promise<RawChainSnapshot>;
}

export interface V2VerificationExpectations {
  readonly address: string;
  readonly network: string;
  readonly codeHash: Hash256;
  /** Hash of the initial runtime data. */
  readonly dataHash: Hash256;
  readonly stateInitHash: Hash256;
  /** A bootstrapped account installs its runtime code and data in its deployment transaction. */
  readonly bootstrapCodeHash?: Hash256;
  readonly programId: Hash256;
  readonly runId: Hash256;
  readonly romRoot: Hash256;
  readonly routeRoot: Hash256;
  readonly staticCommitment: Hash256;
  readonly coreId?: number;
  readonly maxStepsPerAdvance?: number;
}

export interface ReplayEvidence {
  readonly initialState: import("../../emulator/src/model.js").V2State;
  readonly rom: readonly number[];
  /** Optional bindings to cross-check against the deployment's peer table. */
  readonly peerIdsByAddress?: Readonly<Record<string, number>>;
}

export interface TransactionResources {
  readonly totalFeesNano: bigint;
  readonly gasUsed?: bigint;
  readonly computeFeesNano?: bigint;
  readonly storageFeesNano?: bigint;
  readonly action?: {
    readonly totalActions: number;
    readonly skippedActions: number;
    readonly messagesCreated: number;
    readonly messageBits: bigint;
    readonly messageCells: bigint;
    readonly feesNano?: bigint;
    readonly forwardingFeesNano?: bigint;
  };
}

export interface RunResources {
  readonly deploymentData: { readonly bits: number; readonly cells: number };
  readonly accountHeadData: { readonly bits: number; readonly cells: number };
  readonly advances: readonly (TransactionResources & { readonly hash: string; readonly lt: string })[];
}

export interface VerificationReport {
  readonly overall: "verified" | "failed" | "incomplete";
  readonly network: string;
  readonly address: string;
  readonly sources: readonly string[];
  readonly commitments: {
    readonly programId: Hash256;
    readonly runId: Hash256;
    readonly romRoot: Hash256;
    readonly routeRoot: Hash256;
    readonly staticCommitment: Hash256;
  };
  readonly providerAgreement: boolean;
  readonly deployment?: {
    readonly transactionHash?: string;
    readonly transactionLt?: string;
    readonly codeHash?: Hash256;
    readonly dataHash?: Hash256;
    readonly stateInitHash?: Hash256;
  };
  readonly acceptedAdvances: number;
  readonly executedInstructions: bigint;
  readonly deliveredInputs: number;
  readonly duplicateDeliveries: number;
  readonly staleAttempts: number;
  readonly finalStateHash?: Hash256;
  readonly finalStatus?: number;
  readonly finalPc?: number;
  readonly outputCommitment?: Hash256;
  readonly totalFeesNano?: string;
  readonly resources?: RunResources;
  readonly trace?: TonolithTraceV2;
  readonly stateSnapshotsChecked: number;
  readonly replayedMessageKinds: readonly string[];
  readonly errors: readonly string[];
  readonly unresolved: readonly string[];
}

export interface ParsedBody {
  readonly kind: string;
  readonly cell: Cell;
}
