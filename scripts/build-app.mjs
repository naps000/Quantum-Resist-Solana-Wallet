// Bundle the Telegram Mini App into app/dist (static files: host them anywhere over HTTPS,
// or let the bot server serve them).
import { build } from "esbuild";
import { cpSync, mkdirSync, statSync } from "node:fs";

const out = new URL("../app/dist/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [new URL("../app/src/main.ts", import.meta.url).pathname],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022", "safari15"],
  mainFields: ["browser", "module", "main"],
  conditions: ["browser"],
  minify: true,
  sourcemap: false,
  legalComments: "none",
  outfile: `${out}app.js`,
  logLevel: "warning",
});
for (const f of ["index.html", "styles.css", "favicon.svg"]) cpSync(new URL(`../app/${f}`, import.meta.url), `${out}${f}`);
console.log(`app/dist/app.js ${(statSync(`${out}app.js`).size / 1024).toFixed(0)} KB`);
