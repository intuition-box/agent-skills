/**
 * Check that the OWS CLI is available (needed for B3 key import and handy for both paths);
 * with --install, install it with the official command (https://openwallet.sh/#quickstart):
 *   npm install -g @open-wallet-standard/core@<tested version>
 * The Node SDK the scripts import is already a pinned dependency of this package.
 *
 *   node delegation/run.mjs ensure-ows [--install]
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bool, fail, log, main, out, parseArgs } from "../core/cli.js";

const TESTED = "1.4.5";
const MIN = [1, 4, 0];

function findOws(): { bin: string; version: string } | null {
  const candidates = process.platform === "win32" ? ["ows.cmd", "ows"] : ["ows", join(homedir(), ".ows", "bin", "ows")];
  for (const bin of candidates) {
    if (bin.includes("/") && !existsSync(bin)) continue;
    try {
      const v = execFileSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" }).trim();
      const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
      if (m) return { bin, version: m[0] };
    } catch {}
  }
  return null;
}

const atLeast = (v: string) => {
  const p = v.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (p[i]! !== MIN[i]!) return p[i]! > MIN[i]!;
  return true;
};

main(async () => {
  const args = parseArgs();
  let found = findOws();
  if (found && atLeast(found.version)) return out({ status: "ok", ows: found.bin, version: found.version });

  // --ignore-scripts: the package ships prebuilt native binaries as optional dependencies; no install hooks needed.
  const command = ["npm", "install", "-g", "--ignore-scripts", `@open-wallet-standard/core@${TESTED}`];
  if (!bool(args, "install"))
    return out({
      status: found ? "outdated" : "missing",
      found: found ?? null,
      install: command.join(" "),
      docs: "https://openwallet.sh/#quickstart",
      next: "tell the user what will be installed, then re-run with --install (or let the user run the command)",
    });

  log(`installing OWS: ${command.join(" ")}`);
  try {
    // npm output to stderr (stdout is the JSON result); a shell is needed for npm.cmd on Windows.
    execFileSync(command[0]!, command.slice(1), { stdio: ["ignore", 2, 2], shell: process.platform === "win32" });
  } catch (e: any) {
    fail("install_failed", `npm install failed: ${e?.message ?? e}. For now, offer to prepare transactions the user signs, and show the user ${command.join(" ")}`);
  }
  found = findOws();
  if (!found || !atLeast(found.version)) fail("install_failed", "OWS still not found on PATH after install — open a new terminal or add npm's global bin to PATH");
  out({ status: "installed", ows: found!.bin, version: found!.version });
});
