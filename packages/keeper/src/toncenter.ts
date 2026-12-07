import { Address, Cell } from "@ton/core";
import { decodeV2CoreObservation } from "../../sdk/src/observation.js";
import type { KeeperProvider } from "./types.js";

interface ToncenterAccountResponse {
  readonly ok?: unknown;
  readonly result?: { readonly state?: unknown; readonly code?: unknown; readonly data?: unknown };
}

export function createToncenterTestnetKeeperProvider(options: {
  readonly fetch?: typeof fetch;
  readonly apiKey?: string | undefined;
} = {}): KeeperProvider {
  const request = options.fetch ?? globalThis.fetch;
  return {
    id: "toncenter-testnet",
    async readCore(address) {
      const rawAddress = Address.parse(address).toRawString();
      const endpoint = new URL("https://testnet.toncenter.com/api/v2/getAddressInformation");
      endpoint.searchParams.set("address", rawAddress);
      const headers = new Headers({ Accept: "application/json" });
      if (options.apiKey) headers.set("X-API-Key", options.apiKey);
      const response = await request(endpoint, { headers, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`Toncenter testnet returned HTTP ${response.status}`);
      const body = await response.json() as ToncenterAccountResponse | null;
      if (body?.ok !== true || !body.result) throw new Error("Toncenter testnet returned an invalid account response");
      const { state, code, data } = body.result;
      if (state !== "active") throw new Error(`Toncenter testnet account is not active: ${rawAddress}`);
      if (typeof code !== "string" || typeof data !== "string" || code.length === 0 || data.length === 0) {
        throw new Error("Toncenter testnet omitted the account code or data BOC");
      }
      const { runId, stateHash, status, advanceCount, inputCount, pendingOutputs } = decodeV2CoreObservation(Cell.fromBase64(data));
      return {
        address: rawAddress, network: "testnet", runId, stateHash, status, advanceCount, inputCount, pendingOutputs,
        codeHash: Cell.fromBase64(code).hash().toString("hex"),
      };
    },
  };
}
