// Acton substitutes a compiled contract during mutation testing. Its tests
// still import unmodified helper functions. Recompile each helper mutation
// with the boundary tests in an isolated project and require a test failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), "tonolith-queue-bounds-"));
const suite = "tests/v2_queue_bounds.test.tolk";
function test() {
  const { status, stdout, stderr } = spawnSync("acton", ["test", suite, "--color", "never"], {
    cwd: sandbox, encoding: "utf8",
  });
  const log = stdout + stderr;
  assert.match(log, /2 passed in 1 file|1 passed, ✗ 1 failed in 1 file/, log);
  assert.equal(status, log.includes("2 passed") ? 0 : 1, log);
  return status === 0;
}

let caught = 0;
function check(id, line, before, after, module = "queues") {
  const file = `contracts/v2/${module}.tolk`;
  const source = readFileSync(join(project, file), "utf8");
  const rows = source.split("\n");
  const original = rows[line - 1];
  rows[line - 1] = original.replace(before, after);
  assert.notEqual(rows[line - 1], original, `mutation ${id} no longer matches ${file}:${line}`);
  writeFileSync(join(sandbox, file), rows.join("\n"));
  assert(!test(), `mutation ${id} survived`);
  writeFileSync(join(sandbox, file), source);
  console.log(`Caught ${id} at ${file}:${line}`);
  caught++;
}

try {
  for (const file of ["Acton.toml", ".acton", "contracts", suite]) {
    cpSync(join(project, file), join(sandbox, file), { recursive: true });
  }
  assert(test(), "unmodified baseline failed");
  for (const [line, remove, inclusive, disjunction] of [
    [50, 417, 466], [71, 418, 467, 501], [109, 420, 469, 503],
    [130, 421, 470, 504], [374, 422, 477, 510],
  ]) {
    check(remove, line, /assert \(.*\) throw ErrorsV2\.\w+;/, "");
    check(inclusive, line, " < ", " <= ");
    if (disjunction) check(disjunction, line, " && ", " || ");
  }
  check(476, 211, " < ", " <= ");
  for (const [id, line, module] of [
    [409, 15, "peers"], [490, 215], [494, 275], [496, 298], [498, 335], [616, 19, "routes"],
  ]) {
    check(id, line, "index >= 16", "index > 16", module);
  }
  assert(test(), "restored baseline failed");
  console.log(`Caught ${caught} helper mutations`);
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
