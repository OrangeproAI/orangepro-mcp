// Asks whether one source file is still a program, for a project whose tests load TypeScript through
// its own tsx: the file is transformed by the esbuild that tsx itself uses, and never run.
//   node chain-tsx-check.mjs <file>     exit 0 when it transforms, 1 when it does not
// esbuild is taken from the repository's node_modules (beside its tsx), never from OrangePro.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const file = process.argv[2];
if (!file) fail("usage: chain-tsx-check.mjs <file>");
const tsxPkg = join(process.cwd(), "node_modules", "tsx", "package.json");
if (!existsSync(tsxPkg)) fail("tsx is not installed in this repository");
let esbuild;
try {
  esbuild = createRequire(realpathSync(tsxPkg))("esbuild");
} catch (error) {
  fail(`the esbuild beside this repository's tsx could not be loaded: ${error?.message ?? error}`);
}
const LOADERS = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".jsx": "jsx", ".js": "js", ".mjs": "js", ".cjs": "js" };
const loader = LOADERS[extname(file)];
if (!loader) fail(`${file} is not a JavaScript or TypeScript file`);
try {
  esbuild.transformSync(readFileSync(file, "utf8"), { loader, sourcefile: file, logLevel: "silent" });
} catch (error) {
  fail(String(error?.message ?? error).split("\n").slice(0, 5).join("\n"));
}
