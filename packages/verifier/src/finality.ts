import { Address } from "@ton/core";
import { readTestnetJson } from "./testnet.js";
import type { RawChainSnapshot } from "./types.js";

interface TonCenterReceipt {
  readonly hash: string;
  readonly lt: string;
  readonly account: string;
  readonly total_fees: string;
  readonly emulated: boolean;
  readonly finality: string;
  readonly mc_block_seqno: number;
  readonly block_ref: { readonly workchain: number; readonly shard: string; readonly seqno: number };
}

interface TonApiReceipt {
  readonly hash: string;
  readonly lt: string | number;
  readonly account: { readonly address: string };
  readonly total_fees: string | number;
  readonly block: string;
}

interface TonApiBlock {
  readonly global_id: number;
  readonly workchain_id: number;
  readonly shard: string;
  readonly seqno: number;
  readonly root_hash: string;
  readonly file_hash: string;
  readonly prev_refs: readonly string[];
}

interface TonCenterBlock {
  readonly global_id: number;
  readonly workchain: number;
  readonly shard: string;
  readonly seqno: number;
  readonly root_hash: string;
  readonly file_hash: string;
}

const CENTER = "https://testnet.toncenter.com/api/v3/";
const API = "https://testnet.tonapi.io/v2/blockchain/";
const MASTERCHAIN = "-1,8000000000000000";
const BLOCK_ID = /^\((-?\d+),([0-9a-f]{16}),(\d+)\)$/;

export interface TestnetReceiptFinality {
  readonly address: string;
  readonly hash: string;
  readonly lt: string;
  readonly feesNano: string;
  readonly shard: { readonly id: string; readonly rootHash: string; readonly fileHash: string };
  readonly masterchain: { readonly id: string; readonly rootHash: string; readonly fileHash: string };
}

/** Corroborate receipt fees and finalized masterchain inclusion across two testnet providers. */
export async function verifyTestnetReceiptFinality(snapshots: readonly RawChainSnapshot[], options: {
  readonly fetch?: typeof fetch;
  readonly tonCenterKey?: string | undefined;
  readonly tonApiKey?: string | undefined;
} = {}): Promise<readonly TestnetReceiptFinality[]> {
  const request = options.fetch ?? globalThis.fetch;
  const centerHeaders = new Headers({ Accept: "application/json" });
  const apiHeaders = new Headers(centerHeaders);
  if (options.tonCenterKey) centerHeaders.set("X-API-Key", options.tonCenterKey);
  if (options.tonApiKey) apiHeaders.set("Authorization", `Bearer ${options.tonApiKey}`);
  const fromCenter = (url: URL) => readTestnetJson(url, "toncenter-testnet", request, centerHeaders);
  const fromApi = (path: string) => readTestnetJson(new URL(path, API), "tonapi-testnet", request, apiHeaders);
  const blocks = new Map<string, TonApiBlock>();
  const corroboratedMasters = new Map<number, TonApiBlock>();
  const shardLists = new Map<number, readonly string[]>();

  async function readBlock(id: string): Promise<TonApiBlock> {
    const cached = blocks.get(id);
    if (cached !== undefined) return cached;
    if (!BLOCK_ID.test(id)) throw new Error(`invalid block ID ${id}`);
    const block = await fromApi(`blocks/${id}`) as TonApiBlock;
    if (block.global_id !== -3 || id !== `(${block.workchain_id},${block.shard},${block.seqno})` ||
      !/^[0-9a-f]{64}$/.test(block.root_hash) || !/^[0-9a-f]{64}$/.test(block.file_hash)) {
      throw new Error(`TonAPI did not identify testnet block ${id}`);
    }
    blocks.set(id, block);
    return block;
  }

  async function readMaster(seqno: number): Promise<TonApiBlock> {
    const cached = corroboratedMasters.get(seqno);
    if (cached !== undefined) return cached;
    const master = await readBlock(`(${MASTERCHAIN},${seqno})`);
    const url = new URL("blocks", CENTER);
    url.search = new URLSearchParams({ workchain: "-1", seqno: String(seqno), limit: "1" }).toString();
    const { blocks: [other] } = await fromCenter(url) as { blocks: TonCenterBlock[] };
    if (other === undefined || other.global_id !== -3 || other.workchain !== -1 || other.seqno !== seqno ||
      other.shard.toLowerCase() !== master.shard || Buffer.from(other.root_hash, "base64").toString("hex") !== master.root_hash ||
      Buffer.from(other.file_hash, "base64").toString("hex") !== master.file_hash) {
      throw new Error(`providers disagree on finalized testnet masterchain block ${seqno}`);
    }
    corroboratedMasters.set(seqno, master);
    return master;
  }

  async function confirmMasterchainLink(target: string, targetSeqno: number, seqno: number) {
    const master = await readMaster(seqno);
    let tips = shardLists.get(seqno);
    if (tips === undefined) {
      const result = await fromApi(`masterchain/${seqno}/shards`) as { shards: { last_known_block_id: string }[] };
      tips = result.shards.map((shard) => shard.last_known_block_id);
      shardLists.set(seqno, tips);
    }
    const pending = [...tips];
    const visited = new Set<string>();
    while (pending.length > 0 && visited.size < 64) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      const match = BLOCK_ID.exec(id);
      if (match === null || Number(match[1]) !== 0 || Number(match[3]) < targetSeqno) continue;
      visited.add(id);
      const block = await readBlock(id);
      if (id === target) return { masterchain: blockReference(master), shard: blockReference(block) };
      pending.push(...block.prev_refs);
    }
    throw new Error(`TonAPI masterchain block ${seqno} does not reference shard block ${target}`);
  }

  const confirmed: TestnetReceiptFinality[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.network !== "testnet" || snapshot.transactions.length === 0 || snapshot.transactions.length > 100) {
      throw new Error("finality requires a complete testnet carry history of one to 100 receipts per core");
    }
    const address = Address.parse(snapshot.account.address).toRawString();
    const first = snapshot.transactions[0]!;
    const last = snapshot.transactions.at(-1)!;
    const centerUrl = new URL("transactions", CENTER);
    centerUrl.search = new URLSearchParams({ account: address, start_lt: first.lt, end_lt: last.lt, limit: "100" }).toString();
    const [center, api] = await Promise.all([
      fromCenter(centerUrl) as Promise<{ transactions: TonCenterReceipt[] }>,
      fromApi(`accounts/${address}/transactions?before_lt=${BigInt(last.lt) + 1n}&limit=100`) as Promise<{ transactions: TonApiReceipt[] }>,
    ]);
    const centerByHash = new Map(center.transactions.map((row) => [Buffer.from(row.hash, "base64").toString("hex"), row]));
    const apiByHash = new Map(api.transactions.map((row) => [row.hash, row]));
    for (const transaction of snapshot.transactions) {
      const item = centerByHash.get(transaction.hash);
      const other = apiByHash.get(transaction.hash);
      if (item === undefined || other === undefined || item.lt !== transaction.lt || decimal(other.lt) !== transaction.lt ||
        Address.parse(item.account).toRawString() !== address || Address.parse(other.account.address).toRawString() !== address ||
        item.total_fees !== transaction.feesNano || decimal(other.total_fees) !== transaction.feesNano) {
        throw new Error(`providers do not corroborate receipt identity and fees for ${transaction.hash}`);
      }
      if (item.finality !== "finalized" || item.emulated !== false ||
        !Number.isSafeInteger(item.mc_block_seqno) || item.mc_block_seqno <= 0) {
        throw new Error(`TonCenter has not finalized receipt ${transaction.hash}`);
      }
      const { workchain, shard, seqno } = item.block_ref;
      const blockId = `(${workchain},${shard.toLowerCase()},${seqno})`;
      if (workchain !== 0 || other.block !== blockId) throw new Error(`providers disagree on the shard block for ${transaction.hash}`);
      const link = await confirmMasterchainLink(blockId, seqno, item.mc_block_seqno);
      confirmed.push({ address, hash: transaction.hash, lt: transaction.lt, feesNano: item.total_fees, ...link });
    }
  }
  return confirmed;
}

function blockReference(block: TonApiBlock): TestnetReceiptFinality["shard"] {
  return { id: `(${block.workchain_id},${block.shard},${block.seqno})`, rootHash: block.root_hash, fileHash: block.file_hash };
}

function decimal(value: string | number): string {
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  throw new Error("testnet receipt contains an imprecise integer");
}
