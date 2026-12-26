// Bundles the `yaml` package into one ESM file under server/vendor so the plugin needs no
// runtime dependency and installs without npm (CR-004, tech-sop-evaluation.md 2.4).
// Usage (from plugin/): node scripts/vendor-yaml.mjs
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "node_modules/yaml/package.json"), "utf8"));

const result = await build({
  stdin: {
    contents: 'export { parseDocument, stringify, isAlias, visit } from "yaml";\n',
    resolveDir: root,
    sourcefile: "yaml-entry.mjs",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  minify: true,
  legalComments: "none",
  write: false,
});

const code = result.outputFiles[0].text;
const sha = createHash("sha256").update(code).digest("hex");
const header = `// yaml ${pkg.version} (ISC, https://github.com/eemeli/yaml), bundled by scripts/vendor-yaml.mjs.\n// License: server/vendor/LICENSE-yaml. Do not edit; re-run the script to upgrade. sha256 of the code below: ${sha}\n`;
writeFileSync(join(root, "server/vendor/yaml.mjs"), header + code);
copyFileSync(join(root, "node_modules/yaml/LICENSE"), join(root, "server/vendor/LICENSE-yaml"));
console.log(`server/vendor/yaml.mjs ← yaml ${pkg.version} (${code.length} bytes)`);
