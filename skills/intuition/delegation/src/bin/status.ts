/**
 * What can the agent do right now? Per account on the chain: path, delegator kind, each delegation
 * (active / revoked / expired), cap used, 7715 budget, agent gas.
 *
 *   node delegation/run.mjs status [--chain mainnet] [--account 0x…]
 */
import { formatEther, getAddress, type Address } from "viem";
import { delegationManagerAbi } from "../core/abi.js";
import { accountKind, publicClient, supportsCreateFor } from "../core/client.js";
import { main, out, parseArgs, str } from "../core/cli.js";
import { fromJson } from "../core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../core/networks.js";
import { agentWalletName } from "../core/ows.js";
import { listAccounts, loadAgentConfig, loadBudget, loadDelegation } from "../core/store.js";
import { capUsage } from "../core/verify.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(str(args, "chain"));
  const client = publicClient(net);
  const agentCfg = loadAgentConfig();
  const accounts: Address[] = str(args, "account") ? [getAddress(str(args, "account")!)] : listAccounts(net.chainId).map((a) => getAddress(a));

  const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const rows = [];
  for (const account of accounts) {
    const delegations: Record<string, unknown> = {};
    let path: string | null = null;
    let delegator: Address | null = null;
    for (const scope of ["positions", "create", "gas"] as const) {
      const rec = loadDelegation(net.chainId, account, scope);
      if (!rec) continue;
      path = rec.path;
      delegator = rec.delegator;
      const disabled = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [rec.delegationHash] });
      const expired = rec.summary.expiresAt !== null && rec.summary.expiresAt <= chainNow;
      const cap = await capUsage(client, rec);
      delegations[scope] = {
        state: disabled ? "revoked" : expired ? "expired" : "active",
        expiresAt: rec.summary.expiresAt ? new Date(rec.summary.expiresAt * 1000).toISOString() : null,
        cap: cap ? { total: formatEther(cap.capWei), spent: formatEther(cap.spentWei), left: formatEther(cap.capWei - cap.spentWei) } : "none",
        delegate: fromJson(rec.delegation).delegate,
        ...(rec.summary.periodic ? { refill: `${formatEther(BigInt(rec.summary.periodic.amountWei))} TRUST / ${rec.summary.periodic.periodSeconds / 86400} days` } : {}),
      };
    }
    const budget = loadBudget(net.chainId, account);
    rows.push({
      account,
      path,
      delegator,
      delegatorKind: delegator ? await accountKind(client, delegator) : null,
      delegatorBalance: delegator ? formatEther(await client.getBalance({ address: delegator })) : null,
      delegations,
      budget7715: budget
        ? { perPeriod: formatEther(BigInt(budget.periodAmountWei)), periodDays: budget.periodSeconds / 86400, payees: budget.payees, expiry: budget.expiry }
        : null,
    });
  }

  out({
    status: "ok",
    chain: net.name,
    agent: agentCfg ? { owsWallet: agentWalletName(), address: agentCfg.address, gas: formatEther(await client.getBalance({ address: agentCfg.address })) } : null,
    multiVault: { address: net.multiVault, createForSupported: await supportsCreateFor(client, net) },
    accounts: rows,
  });
});
