/**
 * Spending-limit presets, defined in numbers of actions and converted to TRUST with the chain's live
 * costs (atom / claim creation cost, minimum deposit), so the same preset makes sense on every network.
 */
import { formatEther, parseAbi, parseEther, type PublicClient } from "viem";
import type { Network } from "./networks.js";

const mvAbi = parseAbi([
  "function getAtomCost() view returns (uint256)",
  "function getTripleCost() view returns (uint256)",
  "function getGeneralConfig() view returns ((address admin, address protocolMultisig, uint256 feeDenominator, address trustBonding, uint256 minDeposit, uint256 minShare, uint256 atomDataMaxLength, uint256 feeThreshold))",
]);

export type Costs = { atom: bigint; claim: bigint; minDeposit: bigint; typicalStake: bigint };

export async function readCosts(client: PublicClient, net: Network): Promise<Costs> {
  const [atom, claim, cfg] = await Promise.all([
    client.readContract({ address: net.multiVault, abi: mvAbi, functionName: "getAtomCost" }),
    client.readContract({ address: net.multiVault, abi: mvAbi, functionName: "getTripleCost" }),
    client.readContract({ address: net.multiVault, abi: mvAbi, functionName: "getGeneralConfig" }),
  ]);
  // A "typical stake" for sizing presets: 50 × the minimum deposit (0.5 TRUST on mainnet today).
  return { atom, claim, minDeposit: cfg.minDeposit, typicalStake: cfg.minDeposit * 50n };
}

const t = (wei: bigint) => {
  const s = formatEther(wei);
  return s.includes(".") ? s.replace(/(\.\d{0,4})\d*$/, "$1").replace(/\.?0+$/, "") : s;
};

/** Costs carry tiny wei remainders (0.100000000002): counts are rounded and shown as "about N". */
const about = (cap: bigint, unit: bigint) => Math.round(Number(cap) / Number(unit));

/** Clean TRUST amount (≤ 4 decimals) for a cap computed from costs. */
const clean = (wei: bigint) => parseEther(t(wei));

/** What a creation cap buys, e.g. "about 20 atoms or claims". */
export function explainCreate(capWei: bigint, c: Costs): string {
  const a = about(capWei, c.atom);
  const k = about(capWei, c.claim);
  return a === k ? `about ${a} atoms or claims` : `about ${a} atoms or ${k} claims`;
}

/** What a deposit cap buys, e.g. "about 10 stakes of 0.5 TRUST". */
export function explainDeposit(capWei: bigint, c: Costs): string {
  return `about ${about(capWei, c.typicalStake)} stakes of ${t(c.typicalStake)} TRUST`;
}

export type Preset = {
  id: "monthly" | "test" | "unlimited";
  label: string;
  description: string;
  capPositionsWei: bigint | null;
  capCreateWei: bigint | null;
  expiryDays: number;
};

export function presets(c: Costs): Preset[] {
  // Monthly: intense use for a month — 50 claims + 50 atoms, 50 typical stakes. Renewed every month.
  const mCreate = clean(50n * c.claim + 50n * c.atom);
  const mDeposit = clean(50n * c.typicalStake);
  // Quick test: 5 claims, with up to 2 new atoms each, and 5 typical stakes. One week.
  // One extra creation as margin: the rounded amount must really cover the 15 creations it promises.
  const qCreate = clean(6n * c.claim + 10n * c.atom);
  const qDeposit = clean(5n * c.typicalStake);
  return [
    {
      id: "monthly",
      label: "Monthly (Recommended)",
      description: `For intense use over a month. Creating: ${t(mCreate)} TRUST, ${explainCreate(mCreate, c)}. Staking: ${t(mDeposit)} TRUST, ${explainDeposit(mDeposit, c)}. Expires after 30 days; renew monthly.`,
      capPositionsWei: mDeposit,
      capCreateWei: mCreate,
      expiryDays: 30,
    },
    {
      id: "test",
      label: "Quick test",
      description: `Just enough to try it on about 5 claims. Creating: ${t(qCreate)} TRUST, 5 claims plus up to 10 new atoms. Staking: ${t(qDeposit)} TRUST, ${explainDeposit(qDeposit, c)}. Expires after 7 days.`,
      capPositionsWei: qDeposit,
      capCreateWei: qCreate,
      expiryDays: 7,
    },
    {
      id: "unlimited",
      label: "Unlimited",
      description: "No spending limit: the agent could spend your whole balance on stakes and creations until the permissions expire (30 days) or you revoke them.",
      capPositionsWei: null,
      capCreateWei: null,
      expiryDays: 30,
    },
  ];
}

/** Suggested custom amounts, each with what it allows. */
export function customOptions(c: Costs) {
  const create = [5n, 20n, 100n].map((n) => clean(n * c.claim));
  const deposit = [5n, 20n, 100n].map((n) => clean(n * c.typicalStake));
  return {
    create: create.map((w) => ({ trust: t(w), description: explainCreate(w, c) })),
    deposit: deposit.map((w) => ({ trust: t(w), description: explainDeposit(w, c) })),
  };
}
