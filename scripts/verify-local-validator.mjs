import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Address, beginCell, BitString, Cell, external, internal, storeMessage, storeMessageRelaxed, toNano } from "@ton/core";
import { keyPairFromSeed, sign } from "@ton/crypto";
import { decodeAdvanceV2, decodeV2Event, encodeAdvanceV2, encodeDispatchOutputV2 } from "../dist/packages/abi/src/messages.js";
import { buildArtifact } from "../dist/packages/artifact/src/manifest.js";
import { stateHash } from "../dist/packages/emulator/src/commitments.js";
import { advance, deliverInput } from "../dist/packages/emulator/src/executor.js";
import { buildV2StateInitFromArtifact } from "../dist/packages/sdk/src/stateinit.js";
import { buildV2CarryDeployment } from "../dist/packages/sdk/src/carry.js";
import { countDataCells, decodeTonTransaction, parseMessageBody, readTonTransactionResources, verifyAdvanceBatch, verifyV2CarryHistory } from "../dist/packages/verifier/src/index.js";

const { values: options } = parseArgs({ options: {
    "ton-dir": { type: "string" },
    "work-dir": { type: "string", default: "build/local-validator" },
    "run-salt": { type: "string" },
    fibonacci: { type: "boolean" },
    carry: { type: "boolean" },
    "carry-evidence-only": { type: "boolean" },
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

function latestTransaction(account = address) {
    const output = lite(`getaccount ${account}`);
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
    submitTransfers(seqno, [{ to: deployment.address, body, value, init }]);
}

function submitTransfers(seqno, transfers) {
    const order = beginCell()
        .storeUint(0, 32)
        .storeUint(Math.floor(Date.now() / 1000) + 90, 32)
        .storeUint(seqno, 32);
    for (const { to, body, value, init } of transfers) {
        const transfer = internal({ to, value: toNano(value), body, init, bounce: init === undefined });
        order.storeUint(3, 8).storeRef(beginCell().store(storeMessageRelaxed(transfer)).endCell());
    }
    const payload = order.endCell();
    const signed = beginCell().storeBuffer(sign(payload.hash(), secretKey)).storeSlice(payload.beginParse()).endCell();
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

function readTransaction(receipt, account = address) {
    const dump = lite(`lasttransdump ${account} ${receipt.lt} ${receipt.hash} 1`);
    const filename = (options.carry || options["carry-evidence-only"]) ? `tx-${account.split(":")[1]}-${receipt.lt}` : `tx-${receipt.lt}`;
    writeFileSync(join(receipts, `${filename}.txt`), dump);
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
    const transaction = decodeTonTransaction(cell, account);
    assert.equal(transaction.hash, receipt.hash.toLowerCase());
    assert.equal(transaction.lt, receipt.lt);
    writeFileSync(join(receipts, `${filename}.boc`), Buffer.from(transaction.transactionBoc, "base64"));
    return { transaction, resources: readTonTransactionResources(cell) };
}

async function runCarry() {
    const bootstrapBuild = JSON.parse(readFileSync(new URL("../build/TonolithBootstrapV2.json", import.meta.url), "utf8"));
    const descriptor = {
        bootstrapCode: bootstrapBuild.code_boc64, runtimeCode: code_boc64,
        initializer: wallet.toRawString(), runSalt: options["run-salt"] ?? "0".repeat(64),
        lowSource: readFileSync(new URL("../programs/v2/add8-low.tasm", import.meta.url), "utf8"),
        highSource: readFileSync(new URL("../programs/v2/add8-high.tasm", import.meta.url), "utf8"),
    };
    const plan = buildV2CarryDeployment({
        ...descriptor, initializer: wallet, bootstrapCode: Cell.fromBase64(descriptor.bootstrapCode), runtimeCode: Cell.fromBase64(descriptor.runtimeCode),
    });
    const [low, high] = plan.cores.map((entry) => ({
        ...entry, address: entry.bootstrap.address.toRawString(), state: entry.runtime.initialState,
    }));
    if (!options["carry-evidence-only"]) await executeCarrySequence(plan, low, high);
    const network = "local-validator";
    const evidence = [low, high].map((core, index) => {
        const head = latestTransaction(core.address);
        assert(head, `no validator history for ${core.address}`);
        const transactions = [];
        for (let cursor = head; cursor.lt !== "0";) {
            const { transaction } = readTransaction(cursor, core.address);
            transactions.push(transaction);
            cursor = { lt: transaction.prevTransactionLt, hash: transaction.prevTransactionHash };
        }
        const dataFile = join(receipts, `core-${index}-data.boc`);
        const codeFile = join(receipts, `core-${index}-code.boc`);
        lite(`saveaccountdata ${dataFile} ${core.address}`, `saveaccountcode ${codeFile} ${core.address}`);
        assert.deepEqual(latestTransaction(core.address), head, `account head moved while capturing ${core.address}`);
        const stateInitBoc = transactions.find((item) => item.deploymentStateInitBoc !== undefined)?.deploymentStateInitBoc;
        assert(stateInitBoc, `no activation StateInit for ${core.address}`);
        const snapshot = {
            source: "private-lite-client",
            network,
            transactionEvidence: "ton-boc",
            account: {
                address: core.address, balanceNano: head.balanceNano,
                dataBoc: Cell.fromBoc(readFileSync(dataFile))[0].toBoc().toString("base64"),
                codeBoc: Cell.fromBoc(readFileSync(codeFile))[0].toBoc().toString("base64"),
                stateInitBoc,
                lastTransaction: { lt: head.lt, hash: head.hash.toLowerCase() },
            },
            transactions: transactions.reverse(),
        };
        return [snapshot];
    });
    const path = join(receipts, "carry-evidence.json");
    writeFileSync(path, JSON.stringify({ descriptor, network, evidence }, null, 2));
    const report = await verifyV2CarryHistory(plan, network, evidence);
    assert(report.verified, JSON.stringify(report, (_name, value) => typeof value === "bigint" ? value.toString() : value));
    record("carryFinal", { network, runId: plan.runId, low: low.address, high: high.address, outputs: report.carryOutputs,
        fees: report.cores.map((core) => core.totalFeesNano), evidence: path });
}

async function executeCarrySequence(plan, low, high) {
    const sequence = getters(wallet.toRawString(), "seqno");
    assert(sequence);
    let [seqno] = sequence;
    let queryId = 0n;
    for (const core of [low, high]) {
        assert.equal(latestTransaction(core.address), undefined, "use a fresh run salt");
    }
    submitTransfers(seqno++, [low, high].map((core) => ({
        to: core.bootstrap.address, body: core.body, init: core.bootstrap.stateInit, value: "0.4",
    })));
    for (const core of [low, high]) {
        await until(() => getters(core.address, "getCoreStateHashV2")?.[0] === BigInt(`0x${stateHash(core.state)}`) ? true : undefined,
            `activation did not reach ${core.address}`);
        const receipt = readTransaction(latestTransaction(core.address), core.address).transaction;
        assert.equal(receipt.success, true);
        assert(Cell.fromBase64(receipt.deploymentStateInitBoc).equals(core.bootstrap.stateInitCell));
        record("carryActivation", { network: "local-validator", address: core.address, hash: receipt.hash, lt: receipt.lt });
    }

    async function tick(core) {
        const request = {
            queryId: queryId++, runId: plan.runId, expectedAdvanceCount: core.state.advanceCount,
            expectedStateHash: stateHash(core.state), maxInstructions: 1, maxOutputs: 16,
        };
        const expected = advance(core.state, { rom: core.artifact.assembly.words }, request);
        const body = encodeAdvanceV2(request);
        submitTransfers(seqno++, [{ to: core.bootstrap.address, body, value: "0.01" }]);
        await until(() => getters(core.address, "getCoreStateHashV2")?.[0] === BigInt(`0x${expected.nextStateHash}`) ? true : undefined,
            `advance did not reach ${core.address}`);
        const receipt = readTransaction(latestTransaction(core.address), core.address).transaction;
        assert.equal(receipt.success, true);
        assert.equal(verifyAdvanceBatch(receipt, decodeAdvanceV2(body), core.state, expected), undefined);
        core.state = expected.state;
        return expected;
    }
    await tick(high);
    while (low.state.status === 0 && low.state.advanceCount < 16n) await tick(low);
    assert.equal(low.state.status, 3);
    const values = low.state.outbox.map((record) => record.value);
    assert.deepEqual(values, [0, 1]);
    const firstOutput = low.state.outbox[0].outputId;

    for (const output of [...low.state.outbox]) {
        const observed = getters(low.address, "getCoreStateHashV2", "getOutboxCountV2");
        assert(observed);
        const [hash, pending] = observed;
        const attempts = output.outputId === firstOutput ? 2 : 1;
        submitTransfers(seqno++, Array.from({ length: attempts }, () => ({
            to: low.bootstrap.address, value: "0.04",
            body: encodeDispatchOutputV2({
                queryId: queryId++, runId: plan.runId, expectedStateHash: hash.toString(16).padStart(64, "0"), outputId: output.outputId,
            }),
        })));
        await until(() => getters(low.address, "getOutboxCountV2")?.[0] === pending - 1n ? true : undefined,
            "routed output was not acknowledged");
    }
    const carryOutputs = [];
    while (high.state.status === 0 && high.state.advanceCount < 16n) {
        // The raw evidence verifier will replay the two committed deliveries.
        if (high.state.advanceCount === 1n) {
            const latest = latestTransaction(high.address);
            let cursor = latest;
            const messages = [];
            while (cursor.lt !== "0") {
                const item = readTransaction(cursor, high.address).transaction;
                const message = item.inbound && parseMessageBody(item.inbound).message;
                if (item.success && message?.kind === "deliverInput") messages.push({ item, message });
                cursor = { lt: item.prevTransactionLt, hash: item.prevTransactionHash };
            }
            for (const { item, message } of messages.reverse()) {
                const previous = stateHash(high.state);
                const next = deliverInput(high.state, message, message.sourceCoreId);
                const ack = item.outbound.map((out) => parseMessageBody(out).message)
                    .find((out) => out?.kind === "inputAccepted");
                assert.equal(ack?.destinationStateHash, stateHash(next.state));
                if (next.duplicate) assert.equal(stateHash(next.state), previous);
                high.state = next.state;
                record("carryDelivery", { hash: item.hash, outputId: message.outputId, duplicate: next.duplicate,
                    before: previous, after: stateHash(high.state), feesNano: item.feesNano });
            }
            assert.equal(messages.length, 3, "expected two committed inputs and one duplicate");
            assert.equal(high.state.inputCount, 2n);
        }
        const result = await tick(high);
        carryOutputs.push(...result.legacyOutputs.map((item) => item.value));
    }
    assert.equal(high.state.status, 3);
    assert.deepEqual(carryOutputs, [1]);
}

if (options.carry || options["carry-evidence-only"]) {
    await runCarry();
} else {
    await runSingleCore();
}

async function runSingleCore() {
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
}
