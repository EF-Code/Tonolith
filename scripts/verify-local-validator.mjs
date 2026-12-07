import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Address, beginCell, BitString, Cell, external, internal, storeMessage, storeMessageRelaxed, toNano } from "@ton/core";
import { keyPairFromSeed, sign } from "@ton/crypto";
import { decodeAdvanceV2, decodeV2Event, encodeAdvanceV2 } from "../dist/packages/abi/src/messages.js";
import { buildArtifact } from "../dist/packages/artifact/src/manifest.js";
import { stateHash } from "../dist/packages/emulator/src/commitments.js";
import { advance } from "../dist/packages/emulator/src/executor.js";
import { buildV2StateInitFromArtifact } from "../dist/packages/sdk/src/stateinit.js";
import { countDataCells, decodeTonTransaction, readTonTransactionResources, verifyAdvanceBatch } from "../dist/packages/verifier/src/index.js";

const { values: options } = parseArgs({ options: {
    "ton-dir": { type: "string" },
    "work-dir": { type: "string", default: "build/local-validator" },
    "run-salt": { type: "string" },
    fibonacci: { type: "boolean" },
} });
assert(options["ton-dir"], "pass --ton-dir with the TON release directory used to start the local validator");
const tonDir = resolve(options["ton-dir"]);
const directory = resolve(options["work-dir"]);
const globalConfig = join(directory, "node/global.json");
const config = JSON.parse(readFileSync(globalConfig, "utf8"));
assert(config.liteservers.length > 0 && [...config.liteservers, ...(config.liteservers_v2 ?? [])]
    .every((server) => server.ip === 2130706433), "the validator must use loopback lite servers");
const extracted = join(tonDir, "unpacked/lite-client/squashfs-root/AppRun");
const liteClient = existsSync(extracted) ? extracted : join(tonDir, "lite-client");
const wallet = new Address(-1, readFileSync(join(directory, "genesis/main-wallet.addr")).subarray(0, 32));
const { secretKey } = keyPairFromSeed(readFileSync(join(directory, "genesis/main-wallet.pk")));
const { code_boc64 } = JSON.parse(readFileSync(new URL("../build/TonolithCoreV2.json", import.meta.url), "utf8"));
const source = options.fibonacci ? readFileSync(new URL("../programs/v2/fibonacci.tasm", import.meta.url), "utf8") : "LDI 7\nOUT\nHALT\n";
const artifact = buildArtifact(source, {
    name: options.fibonacci ? "fibonacci" : "validator-smoke",
    runSalt: options["run-salt"],
});
const deployment = buildV2StateInitFromArtifact(Cell.fromBase64(code_boc64), artifact);
const address = deployment.address.toRawString();
const receipts = mkdtempSync(join(directory, "verification-"));

function lite(...commands) {
    const args = ["-v", "3", "-C", globalConfig, "-t", "7", ...commands.flatMap((command) => ["-c", command])];
    const result = spawnSync(liteClient, args, { encoding: "utf8", timeout: 10000 });
    if (result.error) throw result.error;
    return result.stdout + result.stderr;
}

function getters(account, ...names) {
    const output = lite(...names.map((name) => `runmethod ${account} ${name}`));
    const values = [...output.matchAll(/^result:\s+\[\s+(\d+)\s+\]/gm)].map((match) => BigInt(match[1]));
    return values.length === names.length ? values : undefined;
}

function latestTransaction() {
    const output = lite(`getaccount ${address}`);
    const match = /last transaction lt = (\d+) hash = ([0-9A-F]+)/.exec(output);
    if (match === null) return undefined;
    return { lt: match[1], hash: match[2], balanceNano: /account balance is \(?(\d+)ng/.exec(output)?.[1] };
}

function broadcast(filename, message) {
    const file = join(receipts, filename);
    writeFileSync(file, beginCell().store(storeMessage(message)).endCell().toBoc());
    return lite(`sendfile ${file}`);
}

function submit(seqno, body, value, init) {
    const transfer = internal({ to: deployment.address, value: toNano(value), body, init, bounce: init === undefined });
    const message = beginCell().store(storeMessageRelaxed(transfer)).endCell();
    const order = beginCell()
        .storeUint(0, 32)
        .storeUint(Math.floor(Date.now() / 1000) + 90, 32)
        .storeUint(seqno, 32)
        .storeUint(3, 8)
        .storeRef(message)
        .endCell();
    const signed = beginCell().storeBuffer(sign(order.hash(), secretKey)).storeSlice(order.beginParse()).endCell();
    assert.match(broadcast(`wallet-${seqno}.boc`, external({ to: wallet, body: signed })), /external message status is 1/);
}

async function until(observe, message) {
    const deadline = Date.now() + 22_000;
    do {
        const result = observe();
        if (result !== undefined) return result;
        await setTimeout(1100);
    } while (Date.now() < deadline);
    throw new Error(message);
}

function record(kind, fields) {
    console.log(JSON.stringify({ kind, ...fields }, (_key, value) => typeof value === "bigint" ? value.toString() : value));
}

function readTransaction(receipt) {
    const dump = lite(`lasttransdump ${address} ${receipt.lt} ${receipt.hash} 1`);
    writeFileSync(join(receipts, `tx-${receipt.lt}.txt`), dump);
    // The lite client prints the ordinary cell tree below its decoded transaction.
    const dumpLines = dump.split(/\r?\n/);
    const start = dumpLines.findIndex((line) => /^x\{[0-9a-f]+_?\}$/i.test(line));
    assert(start >= 0, "validator did not return a transaction cell tree");
    const lines = [];
    for (const line of dumpLines.slice(start)) {
        const match = /^( *)x\{([0-9a-f]*)(_?)\}$/i.exec(line);
        if (!match) break;
        lines.push(match);
    }
    let cursor = 0;
    function readCell(depth) {
        const [, indentation, hex, partial] = lines[cursor++];
        assert.equal(indentation.length, depth);
        let bits = hex.length * 4;
        if (partial) {
            // A partial nibble ends with a terminator bit and zero padding.
            const last = Number.parseInt(hex.at(-1), 16);
            assert(last > 0);
            for (let mask = 1; (last & mask) === 0; mask <<= 1) bits -= 1;
            bits -= 1;
        }
        const bytes = Buffer.from(hex.padEnd(hex.length + (hex.length % 2), "0"), "hex");
        const builder = beginCell().storeBits(new BitString(bytes, 0, bits));
        while (lines[cursor]?.[1].length > depth) builder.storeRef(readCell(depth + 1));
        return builder.endCell();
    }
    const cell = readCell(0);
    const transaction = decodeTonTransaction(cell, address);
    assert.equal(transaction.hash, receipt.hash.toLowerCase());
    assert.equal(transaction.lt, receipt.lt);
    writeFileSync(join(receipts, `tx-${receipt.lt}.boc`), Buffer.from(transaction.transactionBoc, "base64"));
    return { transaction, resources: readTonTransactionResources(cell) };
}

const sequence = getters(wallet.toRawString(), "seqno");
assert(sequence, "the local genesis wallet is unavailable");
let [seqno] = sequence;
assert(latestTransaction() === undefined, "use a fresh validator work directory or a different --run-salt for this program");
submit(seqno++, Cell.EMPTY, "1", deployment.stateInit);
await until(() => getters(address, "getCoreStateHashV2")?.[0] === BigInt(`0x${deployment.initialStateHash}`)
    ? true : undefined, "deployment did not reach the validator account");
const deployed = latestTransaction();
assert(deployed);
const deploymentReceipt = readTransaction(deployed).transaction;
assert.equal(deploymentReceipt.success, true);
assert(Cell.fromBase64(deploymentReceipt.deploymentStateInitBoc).equals(deployment.stateInitCell));
record("deployment", { network: "local-validator", address, ...deployed, codeHash: deployment.codeHash, dataHash: deployment.dataHash });

assert.match(broadcast("external-check.boc", external({ to: deployment.address, body: Cell.EMPTY })), /exit code 191/);
assert.deepEqual(latestTransaction(), deployed);
record("externalRejected", { exitCode: 191 });

let current = deployment.initialState;
const outputs = [];
const steps = options.fibonacci ? 97 : 3;
for (let index = 0; index < steps; index += 1) {
    const request = {
        queryId: BigInt(index), runId: artifact.manifest.runId, expectedAdvanceCount: current.advanceCount,
        expectedStateHash: stateHash(current), maxInstructions: 1, maxOutputs: 16,
    };
    const expected = advance(current, { rom: artifact.assembly.words }, request);
    const body = encodeAdvanceV2(request);
    submit(seqno++, body, "0.01");
    const observed = await until(() => {
        const values = getters(address, "getAdvanceCountV2", "getCoreStateHashV2");
        return values?.[0] === expected.state.advanceCount ? values : undefined;
    }, `advance ${index + 1} did not reach the validator account`);
    assert.equal(observed[1], BigInt(`0x${expected.nextStateHash}`));
    for (const output of expected.legacyOutputs) {
        assert.equal(getters(address, "getOutputCommitmentV2")?.[0], BigInt(`0x${output.outputCommitment}`));
        outputs.push(output.value);
    }
    const receipt = latestTransaction();
    assert(receipt);
    const { transaction, resources } = readTransaction(receipt);
    assert.equal(transaction.success, true);
    assert(resources.action);
    assert.equal(verifyAdvanceBatch(transaction, decodeAdvanceV2(body), current, expected), undefined);
    const expectedEvents = expected.legacyOutputs.map((output) => ({
        kind: "legacyOutputCommitted", queryId: request.queryId, runId: request.runId,
        coreId: artifact.manifest.coreId, ...output,
    }));
    const events = transaction.outbound.filter((message) => message.type === "external-out")
        .map((message) => decodeV2Event(Cell.fromBase64(message.bodyBoc)));
    assert.deepEqual(events.filter((event) => event.kind === "legacyOutputCommitted"), expectedEvents);
    record("advance", { index: index + 1, ...receipt, ...resources, stateHash: expected.nextStateHash, output: expected.legacyOutputs[0]?.value });
    current = expected.state;

    if (index === 0) {
        assert.equal(resources.action.skippedActions, 1);
        submit(seqno++, body, "0.01");
        const stale = await until(() => {
            const latest = latestTransaction();
            return latest?.lt !== receipt.lt ? latest : undefined;
        }, "stale advance was not included");
        const rejection = readTransaction(stale).transaction;
        assert.equal(rejection.success, false);
        assert.equal(rejection.exitCode, 120);
        assert.equal(getters(address, "getCoreStateHashV2")?.[0], BigInt(`0x${expected.nextStateHash}`));
        record("staleRejected", { ...stale, exitCode: 120 });
    }
}

assert.deepEqual(outputs, options.fibonacci ? [1, 1, 2, 3, 5, 8, 13] : [7]);
assert.equal(getters(address, "getStatusV2")?.[0], 3n);
const finalDataFile = join(receipts, "account-data.boc");
lite(`saveaccountdata ${finalDataFile} ${address}`);
const finalData = Cell.fromBoc(readFileSync(finalDataFile))[0];
assert.equal(finalData.refs[1].hash().toString("hex"), stateHash(current));
record("final", {
    ...latestTransaction(), outputs, steps, stateHash: stateHash(current), receipts,
    deploymentData: countDataCells(deployment.data), accountHeadData: countDataCells(finalData),
});
