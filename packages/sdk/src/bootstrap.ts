import { Address, beginCell, contractAddress, storeStateInit, type Cell, type StateInit } from "@ton/core";
import { toBigInt } from "../../emulator/src/commitments.js";

export const V2_ACTIVATE_CORE = 0x544e4c26;

/** Derive the account before constructing any peer's final data. */
export function buildV2BootstrapStateInit(
  bootstrapCode: Cell,
  runtimeCode: Cell,
  initializer: Address,
  runId: string,
  coreId: number,
) {
  const data = beginCell()
    .storeAddress(initializer)
    .storeBuffer(runtimeCode.hash())
    .storeUint(toBigInt(runId), 256)
    .storeUint(coreId, 16)
    .endCell();
  const stateInit: StateInit = { code: bootstrapCode, data };
  const cell = beginCell().store(storeStateInit(stateInit)).endCell();
  return { address: contractAddress(0, stateInit), stateInit, stateInitCell: cell };
}

export function encodeV2Activation(code: Cell, data: Cell): Cell {
  return beginCell().storeUint(V2_ACTIVATE_CORE, 32).storeRef(code).storeRef(data).endCell();
}

export function decodeV2Activation(cell: Cell): { readonly code: Cell; readonly data: Cell } {
  const slice = cell.beginParse();
  if (slice.loadUint(32) !== V2_ACTIVATE_CORE) throw new Error("unexpected bootstrap activation opcode");
  const code = slice.loadRef();
  const data = slice.loadRef();
  slice.endParse();
  return { code, data };
}

export function decodeV2BootstrapData(cell: Cell) {
  const slice = cell.beginParse();
  const initializer = slice.loadAddress();
  const runtimeCodeHash = slice.loadBuffer(32).toString("hex");
  const runId = slice.loadBuffer(32).toString("hex");
  const coreId = slice.loadUint(16);
  slice.endParse();
  return { initializer, runtimeCodeHash, runId, coreId };
}
