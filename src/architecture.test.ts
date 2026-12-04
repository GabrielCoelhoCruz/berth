import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"

// Which folders under src/ each folder may import. A folder may import itself.
const MAY_IMPORT: Record<string, ReadonlyArray<string>> = {
  domain: [],
  core: ["domain"],
  panel: ["domain"],
  app: ["domain", "core", "panel"],
  tui: ["domain", "core", "panel", "app"],
  web: ["domain", "core", "panel", "app"],
  cli: ["domain", "core", "panel", "app", "tui", "web"]
}

const SRC = resolve(import.meta.dirname)
const transpiler = new Bun.Transpiler({ loader: "ts" })
const ALIAS: Record<string, string> = { "#domain/": "domain/", "#core/": "core/", "#panel/": "panel/" }

const sourceFiles = (dir: string): Array<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : []
  })

// The file an import names, or null for a package.
const internal = (from: string, spec: string): string | null => {
  for (const [alias, folder] of Object.entries(ALIAS)) {
    if (spec.startsWith(alias)) return join(SRC, folder, `${spec.slice(alias.length)}.ts`)
  }
  return spec.startsWith(".") ? resolve(dirname(from), spec) : null
}

const imports = (file: string) =>
  transpiler.scanImports(readFileSync(file, "utf8").replace(/^#!.*/, "")).map((i) => i.path)

const folder = (file: string) => relative(SRC, file).split("/")[0]!

const files = sourceFiles(SRC)

describe("architecture", () => {
  it("each folder imports only the folders below it", () => {
    const wrong: Array<string> = []
    for (const file of files) {
      const own = folder(file)
      const allowed = MAY_IMPORT[own]
      if (allowed === undefined) {
        wrong.push(`src/${own}: add this folder to MAY_IMPORT in src/architecture.test.ts`)
        continue
      }
      for (const spec of imports(file)) {
        const target = internal(file, spec)
        if (target === null) continue
        const theirs = folder(target)
        if (theirs !== own && !allowed.includes(theirs)) {
          wrong.push(
            `${relative(SRC, file)} imports ${spec}: src/${own} may import only ${[own, ...allowed].join(", ")}. ` +
              `Move the shared code down, for example to src/app (see src/app/commands.ts).`
          )
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it("domain and panel are pure: they import only effect", () => {
    const wrong = files
      .filter((file) => ["domain", "panel"].includes(folder(file)))
      .flatMap((file) =>
        imports(file)
          .filter((spec) => internal(file, spec) === null && spec !== "effect" && !spec.startsWith("effect/"))
          .map((spec) => `${relative(SRC, file)} imports ${spec}: keep host code in src/tui or src/web`)
      )
    expect(wrong).toEqual([])
  })

  it("the browser bundle (src/web/main.ts) has no server, Bun or Node code", () => {
    const wrong: Array<string> = []
    const seen = new Set<string>()
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      for (const spec of imports(file)) {
        const target = internal(file, spec)
        if (target === null) {
          if (spec !== "effect" && !spec.startsWith("effect/")) wrong.push(`${relative(SRC, file)} imports ${spec}`)
        } else if (["core", "app", "tui", "cli"].includes(folder(target)) || target.endsWith("/web/server.ts")) {
          wrong.push(`${relative(SRC, file)} imports ${spec}: the browser cannot run it; call the server instead`)
        } else {
          visit(target)
        }
      }
    }
    visit(join(SRC, "web/main.ts"))
    expect(wrong).toEqual([])
  })
})
