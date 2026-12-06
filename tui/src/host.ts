// What the interface asks of the machine: it runs the revui binary for everything it reads or writes,
// as the window and the browser do, so the bundle's rules live in one place.

import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join, sep } from "node:path"
import type { Data, Listed, State } from "./model.ts"

const BIN = process.env["REVUI_BIN"] ?? "revui"

interface Ran {
  ok: boolean
  out: string
  problem: string
}

/** The last line a failed command said, without the wrapping the binary puts around an error. */
function problemOf(stderr: string, fallback: string) {
  const lines = stderr.split("\n").filter((line) => line.trim() !== "")
  const last = lines[lines.length - 1] ?? fallback
  return last
    .trim()
    .replace(/^Error: /, "")
    .replace(/^"|"$/g, "")
}

function run(args: string[], input?: string): Ran {
  const ran = spawnSync(BIN, args, { input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
  if (ran.error) {
    return { ok: false, out: "", problem: `Could not run ${BIN}: ${ran.error.message}` }
  }
  if (ran.status !== 0) {
    return { ok: false, out: ran.stdout ?? "", problem: problemOf(ran.stderr ?? "", "revui failed") }
  }
  return { ok: true, out: ran.stdout ?? "", problem: "" }
}

/** Runs revui off the screen's thread, for what waits on a host or an agent. */
function runLater(args: string[], input: string | null, done: (ran: Ran) => void) {
  const child = spawn(BIN, args, { stdio: ["pipe", "pipe", "pipe"] })
  let out = ""
  let err = ""
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")))
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")))
  child.on("error", (error) => done({ ok: false, out: "", problem: `Could not run ${BIN}: ${error.message}` }))
  child.on("close", (code) => {
    done(code === 0 ? { ok: true, out, problem: "" } : { ok: false, out, problem: problemOf(err + out, "revui failed") })
  })
  child.stdin.end(input ?? "")
}

function load(dir: string): { data: Data | null; problem: string } {
  const ran = run(["json", dir])
  if (!ran.ok) {
    return { data: null, problem: ran.problem }
  }
  try {
    return { data: JSON.parse(ran.out) as Data, problem: "" }
  } catch (error) {
    return { data: null, problem: `revui json: ${(error as Error).message}` }
  }
}

function saveState(dir: string, state: State) {
  return run(["state", dir], JSON.stringify(state))
}

function list(): Listed[] {
  const ran = run(["list"])
  if (!ran.ok) {
    return []
  }
  try {
    return JSON.parse(ran.out) as Listed[]
  } catch {
    return []
  }
}

/** Changes whenever the guide, the marks or the conversation were written: what a reload waits for. */
function stamp(dir: string) {
  let out = ""
  for (const name of ["review.json", "state.json", "threads.json", "verify.json"]) {
    try {
      out += `${statSync(join(dir, name)).mtimeMs}:`
    } catch {
      out += "-:"
    }
  }
  return out
}

/** A file of the bundle, read only when it really is inside the bundle. */
function asset(dir: string, path: string): Buffer | null {
  try {
    const root = realpathSync(dir)
    const file = realpathSync(join(dir, path))
    return file === root || file.startsWith(root + sep) ? readFileSync(file) : null
  } catch {
    return null
  }
}

/** Hands a file of the bundle to whatever this machine opens it with. */
function openOutside(dir: string, path: string) {
  try {
    const root = realpathSync(dir)
    const file = realpathSync(join(dir, path))
    if (!file.startsWith(root + sep)) {
      return false
    }
    spawn(process.platform === "darwin" ? "open" : "xdg-open", [file], { stdio: "ignore", detached: true }).unref()
    return true
  } catch {
    return false
  }
}

function isBundle(path: string) {
  return existsSync(join(path, "review.json"))
}

export { asset, isBundle, list, load, openOutside, type Ran, run, runLater, saveState, stamp }
