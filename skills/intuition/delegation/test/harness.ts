/**
 * E2E harness: isolated OWS vault + INTUITION_HOME, commands run through run.mjs exactly like an agent would.
 * Target chain is INTUITION_RPC_URL (an anvil fork) unless E2E_LIVE=1 with real funds.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseEther, type Address, type Chain, type Hex } from "viem";
import { owsToViemAccount } from "@open-wallet-standard/adapters/viem";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function isolatedEnv(extra: Record<string, string> = {}) {
  const base = mkdtempSync(join(tmpdir(), "intuition-e2e-"));
  return {
    ...process.env,
    OWS_VAULT_PATH: join(base, "ows"),
    INTUITION_HOME: join(base, "home"),
    INTUITION_AGENT_WALLET: "e2e-agent",
    INTUITION_DELEGATION_DEV: "1",
    INTUITION_UNATTENDED_SIGNING: "1", // tests only: lets sign-eoa run with --yes
    ...extra,
  } as Record<string, string>;
}

export type Result = { status: string; code?: string; reason?: string; [k: string]: any };

const NO_CHAIN = new Set(["detect-host", "ensure-ows", "provision-agent"]);

export function run(env: Record<string, string>, cmd: string, ...args: string[]): Result {
  if (!NO_CHAIN.has(cmd) && env.INTUITION_CHAIN && !args.includes("--chain")) args = [...args, "--chain", env.INTUITION_CHAIN];
  const r = spawnSync(process.execPath, [join(ROOT, "run.mjs"), cmd, ...args], { env, encoding: "utf8" });
  const lines = (r.stdout || "").trim().split("\n").filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) throw new Error(`${cmd}: no output\nstderr: ${r.stderr}`);
  try {
    return JSON.parse(last);
  } catch {
    throw new Error(`${cmd}: non-JSON output ${last}\nstderr: ${r.stderr}`);
  }
}

let failures = 0;
export function check(label: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail !== undefined ? "\n      " + JSON.stringify(detail, (_, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 600) : ""}`);
  }
}
export const done = () => {
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
};

/** E2E_LIVE=1: run against a real chain, funding from an OWS wallet in the default vault (E2E_FUNDER). */
export const LIVE = process.env.E2E_LIVE === "1";

export function fork(rpc: string, chain?: Chain) {
  const client = createPublicClient({ chain, transport: http(rpc) });
  return {
    client,
    /** Fork: set the balance. Live: transfer `trust` from the funder wallet. */
    async fund(addr: Address, trust: string) {
      if (!LIVE) {
        await client.request({ method: "anvil_setBalance" as any, params: [addr, `0x${parseEther(trust).toString(16)}`] as any });
        return;
      }
      const funder = owsToViemAccount(process.env.E2E_FUNDER ?? "intuition-fee-test", { chain: `eip155:${chain!.id}` });
      const w = createWalletClient({ account: funder, chain, transport: http(rpc) });
      const hash = await w.sendTransaction({ account: funder, chain, to: addr, value: parseEther(trust) });
      await client.waitForTransactionReceipt({ hash });
    },
    /** Live only: send everything left (minus fees) from a test wallet back to the funder. */
    async sweep(from: { address: Address; send: (to: Address, value: bigint) => Promise<Hex> }) {
      if (!LIVE) return;
      const funder = owsToViemAccount(process.env.E2E_FUNDER ?? "intuition-fee-test", { chain: `eip155:${chain!.id}` }).address;
      const bal = await client.getBalance({ address: from.address });
      const fee = (await client.getGasPrice()) * 200_000n;
      if (bal <= fee) return;
      try {
        const hash = await from.send(funder, bal - fee);
        await client.waitForTransactionReceipt({ hash });
      } catch (e: any) {
        console.log(`  ! could not return ${bal - fee} wei from ${from.address}: ${e?.details ?? e?.shortMessage ?? e}`);
      }
    },
    async snapshot(): Promise<Hex> {
      return (await client.request({ method: "evm_snapshot" as any, params: [] as any })) as Hex;
    },
    async warp(seconds: number) {
      if (LIVE) throw new Error("warp is fork-only");
      await client.request({ method: "evm_increaseTime" as any, params: [seconds] as any });
      await client.request({ method: "evm_mine" as any, params: [] as any });
    },
  };
}
