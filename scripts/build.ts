// Builds the berth binary for this computer into dist/: one file, no Bun
// needed to run it. OpenTUI ships a native library per platform, so each
// platform builds on its own machine (see .github/workflows/release.yml).
// Run: bun scripts/build.ts
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const fail = (what: string, logs: ReadonlyArray<unknown>) => {
  console.error(`cannot build ${what}:\n${logs.map(String).join("\n")}`)
  process.exit(1)
}

// The browser panel, embedded so `berth web` needs no source files.
const client = await Bun.build({
  entrypoints: [`${root}src/web/main.ts`],
  target: "browser",
  format: "esm",
  minify: true
})
if (!client.success || client.outputs[0] === undefined) fail("the browser panel", client.logs)
const clientJs = await client.outputs[0]!.text()

const os = process.platform === "darwin" ? "macos" : process.platform
const arch = process.arch === "x64" ? "x64" : process.arch
const outfile = `${root}dist/berth-${os}-${arch}`
const cli = await Bun.build({
  entrypoints: [`${root}src/cli/main.ts`],
  // berth runs in any directory, often one you do not trust: it must not
  // read a bunfig.toml (preload scripts) or a .env from there.
  compile: { outfile, autoloadBunfig: false, autoloadDotenv: false },
  define: {
    BERTH_CLIENT_JS: JSON.stringify(clientJs),
    // The Linux binaries are for glibc. OpenTUI reads this at run time to pick
    // a musl library; fixing it here drops that import from the bundle.
    "process.env.OPENTUI_LIBC": JSON.stringify("glibc")
  },
  minify: true
})
if (!cli.success) fail("berth", cli.logs)
console.log(outfile)
