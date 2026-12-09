// Point the vendored Vector SDK at the program ID in vector.config.json.
//
// Vector's upstream ID (vectorcLB...) is not deployed. Every Vector call in
// the SDK reads the PROGRAM_ID constant in vendor/vector/sdk/ts/src/scheme.ts,
// so this rewrites that one line. Runs on `npm install` (the prepare script).
// The submodule then shows as modified; that is expected.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const root = new URL("..", import.meta.url);
const sdk = new URL("vendor/vector/sdk/ts/src/scheme.ts", root);
if (!existsSync(sdk)) {
  console.error("vendor/vector is missing: run `git submodule update --init` first");
  process.exit(1);
}
const { programId } = JSON.parse(readFileSync(new URL("vector.config.json", root), "utf8"));
if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(programId)) throw new Error(`Bad programId in vector.config.json: ${programId}`);

const src = readFileSync(sdk, "utf8");
const re = /^export const PROGRAM_ID = new PublicKey\("([1-9A-HJ-NP-Za-km-z]+)"\);$/m;
const m = re.exec(src);
if (!m) throw new Error(`PROGRAM_ID not found in ${sdk.pathname}`);
if (m[1] === programId) {
  console.log(`Vector program ID: ${programId}`);
} else {
  writeFileSync(sdk, src.replace(re, `export const PROGRAM_ID = new PublicKey("${programId}");`));
  console.log(`Vector program ID: ${m[1]} -> ${programId}`);
}
