import type { KeeperCoreConfig, KeeperProvider, KeeperRunResult, KeeperWallet } from "./types.js";
import { planNextAction } from "./planner.js";

export async function runKeeperOnce(
  config: KeeperCoreConfig,
  provider: KeeperProvider,
  wallet?: KeeperWallet,
  queryId = 0n,
): Promise<KeeperRunResult> {
  let result: Omit<KeeperRunResult, "errors"> = {
    provider: provider.id,
    ...(wallet === undefined ? {} : { wallet: wallet.id }),
  };
  try {
    const observation = await provider.readCore(config.address);
    const action = planNextAction(config, observation, queryId);
    if (action === undefined) return { ...result, errors: [] };
    result = { ...result, action };
    if (wallet === undefined) return { ...result, errors: [] };
    const submission = await wallet.submitInternal(action.address, action.bodyBoc, action.valueNano);
    result = { ...result, submission };
    if (!submission.acceptedByRpc || submission.transactionHash === undefined) {
      return { ...result, finalized: false, errors: ["RPC acceptance or transaction hash was unavailable; no retry was attempted"] };
    }
    const finality = await wallet.waitForFinality(submission.transactionHash);
    return { ...result, finalized: finality.finalized, errors: finality.finalized ? [] : ["transaction was not masterchain-finalized"] };
  } catch (error) {
    return { ...result, errors: [error instanceof Error ? error.message : String(error)] };
  }
}
