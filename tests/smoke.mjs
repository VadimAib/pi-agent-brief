#!/usr/bin/env node
/**
 * tests/smoke.mjs — F14: smoke test against a real Pi installation.
 *
 * Run with: node tests/smoke.mjs
 *
 * This loads the extension via `pi -e ./index.ts` in a throwaway session and checks
 * that the module graph loads, the tool registers, and the entry point is valid. It
 * does NOT spawn a real child (that needs a real Pi session with a provider); it
 * verifies the surface that `npm run typecheck` and `npm test` cannot.
 *
 * Exit codes: 0 = OK, 1 = failure.
 */

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

let failed = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name} - ${error.message}`);
  }
}

// 1. The entry point must exist and be readable.
check("index.ts exists", () => {
  readFileSync("index.ts", "utf-8");
});

// 2. The package manifest must declare the pi extension entry.
check("package.json pi.extensions points at ./index.ts", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
  const ext = pkg.pi?.extensions;
  if (!Array.isArray(ext) || !ext.includes("./index.ts")) {
    throw new Error(`pi.extensions = ${JSON.stringify(ext)}, expected ["./index.ts"]`);
  }
});

// 3. TypeScript must compile without errors.
check("typecheck passes", () => {
  execSync("npx tsc --noEmit", { stdio: "pipe" });
});

// 4. The extension must load in a throwaway Pi session. `-ne` skips extension discovery,
// so an installed copy of this package cannot conflict with the checkout under test.
// `npx pi` resolves the local devDependency, so the check also runs in CI where the host
// CLI is not on PATH.
check("npx pi -ne -e ./index.ts loads (exit 0)", () => {
  const result = execSync("npx pi -ne -e ./index.ts", {
    stdio: "pipe",
    encoding: "utf-8",
    timeout: 60_000,
  });
  if (result.includes("error") || result.includes("Error")) {
    throw new Error(`load output contained an error: ${result.slice(0, 200)}`);
  }
});

console.log(`\n${failed === 0 ? "ALL OK" : failed + " failure(s)"}`);
process.exit(failed === 0 ? 0 : 1);
