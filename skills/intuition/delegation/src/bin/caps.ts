/**
 * Spending-limit options for the setup question, priced with the chain's live costs.
 *
 *   node delegation/run.mjs caps --chain mainnet                       presets + suggested custom amounts
 *   node delegation/run.mjs caps --chain mainnet --create 3 --deposit 10   what custom amounts allow
 *
 * Each option has a `label` and a `description` ready to show in the question; never show the `id`.
 */
import { formatEther } from "viem";
import { chainFlag, main, out, parseArgs, parseTrust, str } from "../core/cli.js";
import { publicClient } from "../core/client.js";
import { resolveNetwork } from "../core/networks.js";
import { customOptions, explainCreate, explainDeposit, presets, readCosts } from "../core/presets.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, false));
  const costs = await readCosts(publicClient(net), net);
  const create = str(args, "create");
  const deposit = str(args, "deposit");
  out({
    status: "ok",
    chain: net.name,
    costs: { atom: formatEther(costs.atom), claim: formatEther(costs.claim), minDeposit: formatEther(costs.minDeposit), typicalStake: formatEther(costs.typicalStake) },
    presets: presets(costs).map((p) => ({
      id: p.id,
      label: p.label,
      description: p.description,
      capPositions: p.capPositionsWei === null ? "unlimited" : formatEther(p.capPositionsWei),
      capCreate: p.capCreateWei === null ? "unlimited" : formatEther(p.capCreateWei),
      expiryDays: p.expiryDays,
    })),
    custom: { ...customOptions(costs), label: "Custom", description: "Choose the amount for creating and for staking yourself, then the expiry." },
    ...(create ? { createExplained: explainCreate(parseTrust(create, "--create"), costs) } : {}),
    ...(deposit ? { depositExplained: explainDeposit(parseTrust(deposit, "--deposit"), costs) } : {}),
  });
});
