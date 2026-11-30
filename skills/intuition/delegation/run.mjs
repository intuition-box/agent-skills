#!/usr/bin/env node
/**
 * Launcher for the delegation scripts. Plain Node ≥ 20.6, no dependencies.
 *
 *   node <skill>/delegation/run.mjs <command> [flags]
 *
 * Skill folders may be read-only once installed, so on first use the scripts are copied to
 * $INTUITION_HOME/runtime/delegation-<content hash> (default ~/.intuition) and their pinned
 * dependencies installed there with `npm ci` from the committed lockfile. Later runs reuse it.
 * In a repo checkout with node_modules present, the scripts run in place.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const COMMANDS = {
  "detect-host": ["src/bin/detect-host.ts"],
  "ensure-ows": ["src/bin/ensure-ows.ts"],
  "provision-agent": ["src/bin/provision-agent.ts"],
  "sign-eoa": ["src/bin/sign-eoa.ts"],
  "setup-server": ["src/bin/setup-server.ts"],
  status: ["src/bin/status.ts"],
  revoke: ["src/bin/revoke.ts"],
  deposit: ["src/bin/act.ts", "deposit"],
  withdraw: ["src/bin/act.ts", "withdraw"],
  "create-atoms": ["src/bin/act.ts", "create-atoms"],
  "create-triples": ["src/bin/act.ts", "create-triples"],
  fund: ["src/bin/act.ts", "fund"],
  "refill-gas": ["src/bin/act.ts", "refill-gas"],
};

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 20 || (major === 20 && minor < 6)) {
  console.log(JSON.stringify({ status: "error", code: "node_too_old", reason: `Node ≥ 20.6 required, found ${process.versions.node}` }));
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || !COMMANDS[cmd]) {
  console.log(JSON.stringify({ status: "error", code: "bad_command", reason: `usage: run.mjs <${Object.keys(COMMANDS).join("|")}> [flags]` }));
  process.exit(1);
}

const SHIPPED = ["package.json", "package-lock.json", "tsconfig.json", "src", "web"];

function files(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

function runtimeDir() {
  if (existsSync(join(here, "node_modules", "tsx")) && existsSync(join(here, "node_modules", "viem"))) return here;
  const h = createHash("sha256");
  for (const entry of SHIPPED) {
    const p = join(here, entry);
    if (!existsSync(p)) continue;
    for (const f of statSync(p).isDirectory() ? files(p).sort() : [p]) h.update(relative(here, f)).update(readFileSync(f));
  }
  const home = process.env.INTUITION_HOME || join(homedir(), ".intuition");
  const dir = join(home, "runtime", `delegation-${h.digest("hex").slice(0, 16)}`);
  if (existsSync(join(dir, ".ready"))) return dir;

  process.stderr.write(`first run: installing the delegation scripts' pinned dependencies into ${dir} …\n`);
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  for (const entry of SHIPPED) if (existsSync(join(here, entry))) cpSync(join(here, entry), join(tmp, entry), { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const r = spawnSync(npm, ["ci", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: tmp, stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    console.log(JSON.stringify({ status: "error", code: "install_failed", reason: "npm ci failed — check network access to the npm registry" }));
    process.exit(1);
  }
  writeFileSync(join(tmp, ".ready"), new Date().toISOString());
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  return dir;
}

const dir = runtimeDir();
const tsx = pathToFileURL(createRequire(join(dir, "package.json")).resolve("tsx/esm")).href;
const [script, ...preArgs] = COMMANDS[cmd];
const r = spawnSync(process.execPath, ["--import", tsx, join(dir, script), ...preArgs, ...rest], { stdio: "inherit", env: process.env });
process.exit(r.status ?? 1);
