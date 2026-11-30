/**
 * Local store for signed delegations and agent settings, outside any repo:
 *   $INTUITION_HOME (default ~/.intuition)/delegations/<chainId>/<account>/<scope>.json          (current, used by the agent)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/history/<scope>-<hash>.json                 (every one ever signed, for revocation)
 *   $INTUITION_HOME/delegations/<chainId>/<account>/budget-7715-<purpose>.json   (B2 recurring budgets:
 *       "smart-account" pays only the smart account, "gas" pays only the agent)
 *   $INTUITION_HOME/agent.json                                        (agent OWS wallet name)
 * A signed delegation is a bearer credential only for its `delegate` (the agent), and holds no key.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { DelegationJson } from "./delegation.js";
import type { DelegationPath, ScopeName, ScopeSummary } from "./scopes.js";

export const home = () => process.env.INTUITION_HOME || join(homedir(), ".intuition");

export type DelegationRecord = {
  version: 1;
  kind: "delegation";
  path: DelegationPath;
  scope: ScopeName;
  chainId: number;
  /** Whose positions / terms: the user's EOA in both paths. */
  account: Address;
  /** Who signed: the EOA (B3) or the Hybrid smart account (B2). */
  delegator: Address;
  /** B2: the EOA that owns the smart account. */
  owner?: Address;
  delegate: Address;
  delegationManager: Address;
  delegationHash: Hex;
  permissionContext: Hex;
  summary: ScopeSummary;
  delegation: DelegationJson;
  createdAt: string;
};

export type BudgetPurpose = "smart-account" | "gas";

/** ERC-7715 grant from MetaMask (B2 funding). One per purpose, each restricted to a single payee. */
export type BudgetRecord = {
  version: 1;
  kind: "budget-7715";
  purpose: BudgetPurpose;
  /** The only address this budget can pay (verified in the permission context's caveats). */
  payee: Address;
  chainId: number;
  account: Address;
  /** Session account the permission was granted to (the agent). */
  to: Address;
  permissionType: string;
  periodAmountWei: string;
  periodSeconds: number;
  startTime: number | null;
  expiry: number | null;
  context: Hex;
  delegationManager: Address;
  dependencies: { factory: Address; factoryData: Hex }[];
  createdAt: string;
};

const dirFor = (chainId: number, account: Address) => join(home(), "delegations", String(chainId), account.toLowerCase());

function writePrivate(path: string, data: unknown) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {}
}

/**
 * Save as the current delegation for its scope, and archive it. Replacing the current file does not
 * disable the previous delegation on-chain; the archive keeps its full struct so it can still be revoked.
 */
export function saveDelegation(r: DelegationRecord): string {
  const dir = dirFor(r.chainId, r.account);
  mkdirSync(join(dir, "history"), { recursive: true, mode: 0o700 });
  writePrivate(join(dir, "history", `${r.scope}-${r.delegationHash.toLowerCase()}.json`), r);
  const p = join(dir, `${r.scope}.json`);
  writePrivate(p, r);
  return p;
}

/** Every delegation ever saved for this account (optionally one scope), newest first. */
export function loadHistory(chainId: number, account: Address, scope?: ScopeName): DelegationRecord[] {
  const dir = join(dirFor(chainId, account), "history");
  const recs: DelegationRecord[] = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".json") && (!scope || f.startsWith(`${scope}-`)))
        .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as DelegationRecord)
    : [];
  for (const s of scope ? [scope] : (["positions", "create", "gas"] as ScopeName[])) {
    const cur = loadDelegation(chainId, account, s);
    if (cur && !recs.some((r) => r.delegationHash.toLowerCase() === cur.delegationHash.toLowerCase())) recs.push(cur);
  }
  return recs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function loadDelegation(chainId: number, account: Address, scope: ScopeName): DelegationRecord | null {
  const p = join(dirFor(chainId, account), `${scope}.json`);
  if (!existsSync(p)) return null;
  const r = JSON.parse(readFileSync(p, "utf8")) as DelegationRecord;
  if (r.kind !== "delegation" || r.chainId !== chainId || r.account.toLowerCase() !== account.toLowerCase())
    throw new Error(`${p} does not match chain ${chainId} / account ${account}`);
  return r;
}

export function saveBudget(r: BudgetRecord): string {
  const dir = dirFor(r.chainId, r.account);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = join(dir, `budget-7715-${r.purpose}.json`);
  writePrivate(p, r);
  return p;
}

export function loadBudget(chainId: number, account: Address, purpose: BudgetPurpose): BudgetRecord | null {
  const p = join(dirFor(chainId, account), `budget-7715-${purpose}.json`);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as BudgetRecord) : null;
}

/** All accounts with at least one record on this chain. */
export function listAccounts(chainId: number): Address[] {
  const dir = join(home(), "delegations", String(chainId));
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name as Address);
}



export type AgentConfig = { owsWallet: string; address: Address };

export function loadAgentConfig(): AgentConfig | null {
  const p = join(home(), "agent.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as AgentConfig) : null;
}

export function saveAgentConfig(c: AgentConfig) {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writePrivate(join(home(), "agent.json"), c);
}
