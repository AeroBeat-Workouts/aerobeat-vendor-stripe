// @ts-check
// Minimal test runner. The AeroBeat repos use plain node scripts with node:assert
// rather than a framework, so this stays consistent with that and adds only the
// little that e2e work needs: suites, named cases, structured failure output, and
// an explicit "expected error code" assertion helper.

import { pathToFileURL } from "node:url";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SUITES = {
  all: "test",
};

/**
 * @typedef {{ name: string, fn: () => Promise<void> }} TestCase
 * @typedef {{ name: string, cases: TestCase[], file: string }} Suite
 */

/** @type {Suite[]} */
const suites = [];
/** @type {{ suite: string, name: string, status: "pass"|"fail", error?: Error }[]} */
const results = [];

/** @param {string} name */
export function suite(name) {
  /** @type {Suite} */
  const s = { name, cases: [], file: "" };
  suites.push(s);
  return s;
}

/**
 * @param {string} name
 * @param {() => Promise<void>} fn
 */
export function test(name, fn) {
  const current = suites.at(-1);
  if (!current) throw new Error("test() called before suite()");
  current.cases.push({ name, fn });
}

/**
 * Assert that fn throws an error carrying the expected machine-readable code.
 * This is the main helper for the error-taxonomy work: a test asserts the exact
 * code, so adding or silently changing a code breaks the test on purpose.
 *
 * @param {() => Promise<unknown> | unknown} fn
 * @param {string} expectedCode
 * @param {string} [label]
 */
export async function expectCode(fn, expectedCode, label) {
  const what = label ?? "operation";
  let threw = false;
  try {
    await fn();
  } catch (error) {
    threw = true;
    const code = /** @type {{code?: string}} */ (error)?.code;
    if (code !== expectedCode) {
      throw new Error(
        `${what}: expected error code "${expectedCode}", got "${code ?? "(none)"}". ` +
          `Message: ${/** @type {Error} */ (error)?.message ?? error}`,
      );
    }
  }
  if (!threw) {
    throw new Error(`${what}: expected error code "${expectedCode}" but nothing was thrown`);
  }
}

/**
 * @param {() => Promise<unknown> | unknown} fn
 * @param {string} [label]
 */
export async function expectOk(fn, label) {
  try {
    return await fn();
  } catch (error) {
    throw new Error(`${label ?? "operation"}: expected success, threw ${/** @type {Error} */ (error)?.message ?? error}`);
  }
}

/** @param {string} dir */
async function loadSuite(dir) {
  /** @type {string[]} */
  let files = [];
  try {
    files = (await readdir(join(ROOT, dir))).filter((f) => f.endsWith(".test.js")).sort();
  } catch {
    return 0;
  }
  for (const file of files) {
    const before = suites.length;
    await import(pathToFileURL(join(ROOT, dir, file)).href);
    for (let i = before; i < suites.length; i += 1) suites[i].file = file;
  }
  return files.length;
}

/** @param {string} name */
async function main(name) {
  const dir = SUITES[/** @type {keyof typeof SUITES} */ (name)];
  if (!dir) {
    console.error(`unknown suite "${name}". Known: ${Object.keys(SUITES).join(", ")}`);
    process.exit(2);
  }
  const fileCount = await loadSuite(dir);
  if (fileCount === 0) {
    console.error(`no test files found in ${dir}/`);
    process.exit(2);
  }

  for (const s of suites) {
    for (const c of s.cases) {
      try {
        await c.fn();
        results.push({ suite: s.name, name: c.name, status: "pass" });
      } catch (error) {
        results.push({ suite: s.name, name: c.name, status: "fail", error: /** @type {Error} */ (error) });
      }
    }
  }

  let pass = 0;
  let fail = 0;
  for (const r of results) {
    if (r.status === "pass") {
      pass += 1;
      console.log(`  ok   ${r.suite} :: ${r.name}`);
    } else {
      fail += 1;
      console.log(`  FAIL ${r.suite} :: ${r.name}`);
      console.log(`       ${r.error?.message ?? r.error}`);
      if (r.error?.stack) {
        const frame = r.error.stack.split("\n").find((l) => l.includes("/test/"));
        if (frame) console.log(`       at ${frame.trim()}`);
      }
    }
  }
  console.log(`\n${pass} passing, ${fail} failing (${results.length} cases)`);
  process.exit(fail === 0 ? 0 : 1);
}

main(process.argv[2] ?? "all");