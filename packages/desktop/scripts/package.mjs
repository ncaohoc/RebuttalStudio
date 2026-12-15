// Builds the installer: one bundled main process file, so only node-pty ships as a separate module.
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { build as buildInstaller } from "electron-builder";

const root = path.resolve(import.meta.dirname, "..");
const staging = path.join(root, "bundle");

fs.rmSync(staging, { recursive: true, force: true });
await build({
  entryPoints: [path.join(root, "src/main.ts")],
  outfile: path.join(staging, "main.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["electron", "node-pty"],
  // Bundled CommonJS packages still call require() for Node's own modules
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
fs.copyFileSync(path.join(root, "src/preload.cjs"), path.join(staging, "preload.cjs"));

await buildInstaller({ projectDir: root, publish: "never" });
