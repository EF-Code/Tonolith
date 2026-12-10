import type { Address, Cell } from "@ton/core";
import { deriveRunId } from "../../artifact/src/commitments.js";
import { buildArtifact } from "../../artifact/src/manifest.js";
import type { RouteDescriptor } from "../../artifact/src/routes.js";
import { buildV2BootstrapStateInit, encodeV2Activation } from "./bootstrap.js";
import { buildV2StateInitFromArtifact } from "./stateinit.js";

/** Prepare both addresses, then commit each core's final peer table. */
export function buildV2CarryDeployment(config: {
  readonly bootstrapCode: Cell;
  readonly runtimeCode: Cell;
  readonly initializer: Address;
  readonly runSalt: string;
  readonly lowSource: string;
  readonly highSource: string;
}) {
  const routes: readonly RouteDescriptor[] = [0, 1].map((port) => ({
    sourceCoreId: 0, sourcePort: port, destinationCoreId: 1, destinationPort: port, delay: 1, maxRecordsPerEpoch: 16,
  }));
  // Start the high core in the first receiving epoch using its real VM.
  const sources = [config.lowSource, "YIELD\n" + config.highSource] as const;
  const names = ["add8-low", "add8-high"] as const;
  const programDescriptors = sources.map((source, coreId) =>
    buildArtifact(source, { name: names[coreId]!, coreId, routes, runSalt: config.runSalt }).manifest);
  const runId = deriveRunId(programDescriptors.map((manifest) => manifest.programId), programDescriptors[0]!.routeRoot, config.runSalt);
  const boots = sources.map((_source, coreId) =>
    buildV2BootstrapStateInit(config.bootstrapCode, config.runtimeCode, config.initializer, runId, coreId));
  const cores = sources.map((source, coreId) => {
    const peerId = 1 - coreId;
    const peers = [{ coreId: peerId, address: boots[peerId]!.address.toRawString() }];
    const artifact = buildArtifact(source, { name: names[coreId]!, coreId, routes, peers, runId, runSalt: config.runSalt });
    const runtime = buildV2StateInitFromArtifact(config.runtimeCode, artifact);
    const bootstrap = boots[coreId]!;
    return { artifact, runtime, bootstrap, body: encodeV2Activation(config.runtimeCode, runtime.data) };
  });
  return { runId, cores };
}
