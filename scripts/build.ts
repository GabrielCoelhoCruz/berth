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
  minify: true,
  metafile: true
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
  minify: true,
  metafile: true
})
if (!cli.success) fail("berth", cli.logs)

// The license text of each package inside the binary, as their licenses ask.
// The CLI bundle includes the browser panel only as text, so both bundles count.
// A package path is the part after the last node_modules/.
const packages = new Set<string>()
for (const input of [...Object.keys(cli.metafile?.inputs ?? {}), ...Object.keys(client.metafile?.inputs ?? {})]) {
  const match = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input)
  if (match !== null) packages.add(match[1]!)
}
const notices: Array<string> = [
  "Third-party licenses for the berth binary.",
  "",
  "The binary contains the Bun runtime (https://bun.sh, MIT) with JavaScriptCore and WebKit",
  "(LGPL-2.0, source at https://github.com/oven-sh/webkit). See https://bun.sh/docs/project/license.",
  "berth's own source, to rebuild it with a changed runtime: https://github.com/GabrielCoelhoCruz/berth",
  ""
]
for (const name of [...packages].sort()) {
  const dir = `${root}node_modules/${name}`
  // Every license, notice and source-offer file: a native package can hold many
  // (OpenTUI's has one per library it links, and FFmpeg's source offer).
  const files = [...new Bun.Glob("{LICENSE,LICENCE,license,licence,COPYING,NOTICE,AUTHORS,PATENTS}*").scanSync({ cwd: dir })]
  files.push(...new Bun.Glob("*-SOURCE.md").scanSync({ cwd: dir }))
  if (files.length === 0) fail(`the license of ${name}`, ["no LICENSE file"])
  for (const file of files.sort()) {
    notices.push(`=== ${name}: ${file} ===`, "", (await Bun.file(`${dir}/${file}`).text()).trim(), "")
  }
}
await Bun.write(`${root}dist/THIRD_PARTY_LICENSES-${os}-${arch}.txt`, notices.join("\n"))
console.log(outfile)
