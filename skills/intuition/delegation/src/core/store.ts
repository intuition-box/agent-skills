/**
 * Local store for signed delegations and agent settings, outside any repo:
 *   $INTUITION_HOME (default ~/.intuition)/delegations/<chainId>/<account>/<scope>.json
 *   $INTUITION_HOME/delegations/<chainId>/<account>/budget-7715.json   (B2 recurring budget)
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

/** ERC-7715 grant from MetaMask (B2 funding). */
export type BudgetRecord = {
  version: 1;
  kind: "budget-7715";
  chainId: number;
  account: Address;
  /** Session account the permission was granted to (the agent). */
  to: Address;
  permissionType: string;
  periodAmountWei: string;
  periodSeconds: number;
  startTime: number | null;
  expiry: number | null;
  payees: Address[] | null;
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

export function saveDelegation(r: DelegationRecord): string {
  const dir = dirFor(r.chainId, r.account);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = join(dir, `${r.scope}.json`);
  writePrivate(p, r);
  return p;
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
  const p = join(dir, "budget-7715.json");
  writePrivate(p, r);
  return p;
}

export function loadBudget(chainId: number, account: Address): BudgetRecord | null {
  const p = join(dirFor(chainId, account), "budget-7715.json");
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

export function listRecords(chainId: number, account: Address): string[] {
  const dir = dirFor(chainId, account);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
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
