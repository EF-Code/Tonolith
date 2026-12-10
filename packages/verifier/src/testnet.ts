import { setTimeout } from "node:timers/promises";
import { Address, Cell } from "@ton/core";
import { decodeTonTransaction } from "./transaction.js";
import type { RawAccountSnapshot, RawChainSource, RawTransactionSnapshot } from "./types.js";

export type TestnetHistoryProvider = "toncenter" | "tonapi";

type JsonRecord = Record<string, unknown>;
type TransactionId = NonNullable<RawAccountSnapshot["lastTransaction"]>;
const ZERO_HASH = "0".repeat(64);

/** Retrieve the complete account history from a single testnet API. */
export function createTestnetHistorySource(provider: TestnetHistoryProvider, options: {
  readonly fetch?: typeof fetch;
  readonly apiKey?: string | undefined;
} = {}): RawChainSource {
  const toncenter = provider === "toncenter";
  const id = `${provider}-testnet`;
  const request = options.fetch ?? globalThis.fetch;
  const headers = new Headers({ Accept: "application/json" });
  if (options.apiKey) {
    if (toncenter) headers.set("X-API-Key", options.apiKey);
    else headers.set("Authorization", `Bearer ${options.apiKey}`);
  }

  async function read(url: URL): Promise<unknown> {
    const body = await readTestnetJson(url, id, request, headers);
    if (!toncenter) return body;
    const envelope = record(body);
    if (envelope.ok !== true) throw new Error(`${id} returned an unsuccessful response`);
    return envelope.result;
  }

  return {
    id,
    async fetchSnapshot(address) {
      const rawAddress = Address.parse(address).toRawString();
      const accountUrl = new URL(toncenter
        ? "https://testnet.toncenter.com/api/v2/getAddressInformation"
        : `https://testnet.tonapi.io/v2/blockchain/accounts/${rawAddress}`);
      if (toncenter) accountUrl.searchParams.set("address", rawAddress);
      const data = record(await read(accountUrl));
      if ((toncenter ? data.state : data.status) !== "active") throw new Error(`${id} account is not active: ${rawAddress}`);
      const encoding = toncenter ? "base64" : "hex";
      const head = toncenter
        ? transactionId(record(data.last_transaction_id), encoding)
        : transactionId({ hash: data.last_transaction_hash, lt: data.last_transaction_lt }, encoding);
      const account = {
        address: rawAddress,
        balanceNano: unsignedDecimal(data.balance),
        codeBoc: encodeBoc(decodeBoc(data.code, encoding)),
        dataBoc: encodeBoc(decodeBoc(data.data, encoding)),
        lastTransaction: head,
      };
      const transactions: RawTransactionSnapshot[] = [];
      let cursor = head;
      while (cursor.lt !== "0") {
        const pageUrl = new URL(toncenter
          ? "https://testnet.toncenter.com/api/v2/getTransactions"
          : `${accountUrl.href}/transactions`);
        pageUrl.searchParams.set("limit", "100");
        if (toncenter) {
          pageUrl.searchParams.set("address", rawAddress);
          pageUrl.searchParams.set("lt", cursor.lt);
          pageUrl.searchParams.set("hash", Buffer.from(cursor.hash, "hex").toString("base64"));
          pageUrl.searchParams.set("archival", "true");
        } else {
          // TonAPI's upper bound is exclusive. The requested transaction must head the page.
          pageUrl.searchParams.set("before_lt", (BigInt(cursor.lt) + 1n).toString());
        }
        const page = await read(pageUrl);
        const rows = toncenter ? page : record(page).transactions;
        if (!Array.isArray(rows) || rows.length === 0) throw new Error(`${id} history is missing at logical time ${cursor.lt}`);
        if (transactions.length + rows.length > 10_000) throw new Error(`${id} history exceeds the capture limit`);
        for (const row of rows) {
          const item = record(row);
          const listed = transactionId(toncenter ? record(item.transaction_id) : item, encoding);
          const transaction = decodeTonTransaction(decodeBoc(toncenter ? item.data : item.raw, encoding), rawAddress);
          if (transaction.lt !== cursor.lt || transaction.hash !== cursor.hash || listed.lt !== cursor.lt || listed.hash !== cursor.hash) {
            throw new Error(`${id} returned a transaction outside the anchored history at logical time ${cursor.lt}`);
          }
          const lt = transaction.prevTransactionLt!;
          if (BigInt(lt) >= BigInt(cursor.lt)) throw new Error(`${id} returned non-decreasing predecessor logical time`);
          cursor = { hash: transaction.prevTransactionHash!, lt };
          transactions.push(transaction);
        }
      }
      if (cursor.hash !== ZERO_HASH || transactions.length === 0) throw new Error(`${id} history has an invalid origin`);
      const deployments = transactions.filter((transaction) => transaction.success && transaction.deploymentStateInitBoc !== undefined);
      if (deployments.length !== 1) throw new Error(`${id} history does not contain a unique successful deployment StateInit`);
      return {
        source: id,
        network: "testnet",
        transactionEvidence: "ton-boc",
        account: { ...account, stateInitBoc: deployments[0]!.deploymentStateInitBoc! },
        transactions: transactions.reverse(),
      };
    },
  };
}

export async function readTestnetJson(url: URL, id: string, request: typeof fetch, headers: Headers): Promise<unknown> {
  const fetchPage = () => request(url, { headers, signal: AbortSignal.timeout(15_000) });
  let response = await fetchPage();
  for (const fallbackDelay of [1_000, 2_000]) {
    if (response.status !== 429) break;
    const delay = retryDelay(response.headers.get("Retry-After"), fallbackDelay);
    if (delay > 10_000) break;
    await response.body?.cancel();
    await setTimeout(delay);
    response = await fetchPage();
  }
  if (!response.ok) throw new Error(`${id} returned HTTP ${response.status}`);
  return response.json() as Promise<unknown>;
}

function retryDelay(header: string | null, fallbackDelay: number): number {
  if (header === null) return fallbackDelay;
  if (/^\d+$/.test(header)) return Number(header) * 1_000;
  const retryAt = Date.parse(header);
  return Number.isNaN(retryAt) ? fallbackDelay : Math.max(0, retryAt - Date.now());
}

function record(value: unknown): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid testnet API object");
  return value as JsonRecord;
}

function unsignedDecimal(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  throw new Error("invalid or imprecise unsigned integer from testnet API");
}

function transactionId(value: JsonRecord, encoding: "base64" | "hex"): TransactionId {
  const hash = decodeBytes(value.hash, encoding);
  if (hash.length !== 32) throw new Error("invalid transaction hash from testnet API");
  return { hash: hash.toString("hex"), lt: unsignedDecimal(value.lt) };
}

function decodeBytes(value: unknown, encoding: "base64" | "hex"): Buffer {
  const pattern = encoding === "hex" ? /^(?:[a-f0-9]{2})+$/i : /^[a-z0-9+/]+={0,2}$/i;
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`invalid ${encoding} data from testnet API`);
  return Buffer.from(value, encoding);
}

function decodeBoc(value: unknown, encoding: "base64" | "hex"): Cell {
  const roots = Cell.fromBoc(decodeBytes(value, encoding));
  if (roots.length !== 1) throw new Error("testnet API BOC must have exactly one root cell");
  return roots[0]!;
}

function encodeBoc(value: Cell): string {
  return value.toBoc({ idx: false }).toString("base64");
}
