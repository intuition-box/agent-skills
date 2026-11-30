/**
 * Redemption engine: authority gate → simulate `redeemDelegations` from the agent → send → receipt.
 * Also keeps the agent's gas topped up from the user's gas delegation (B3) or 7715 budget (B2).
 */
import { parseEther, type Address, type Hex, type PublicClient } from "viem";
import { errorMessage, findRevertData } from "./client.js";
import { explainRevert } from "./errors.js";
import { MODE_SINGLE_DEFAULT, encodeExecution, redeemCalldata } from "./delegation.js";
import { FRAMEWORK, type Network } from "./networks.js";
import { agentWalletClient } from "./ows.js";
import { DEFAULTS } from "./scopes.js";
import { loadBudget, loadDelegation, type DelegationRecord } from "./store.js";
import { authorityGate } from "./verify.js";
import { fail, fmt, log } from "./cli.js";

export type Call = { target: Address; value: bigint; data: Hex };

export async function simulateRedeem(client: PublicClient, agent: Address, ctx: Hex, call: Call): Promise<string | null> {
  try {
    await client.call({ account: agent, to: FRAMEWORK.delegationManager, data: redeemCalldata(ctx, call.target, call.value, call.data) });
    return null;
  } catch (e) {
    return explainRevert(findRevertData(e), errorMessage(e));
  }
}

export async function sendRedeem(client: PublicClient, net: Network, ctx: Hex, call: Call) {
  const { client: w, address } = agentWalletClient(net);
  const data = redeemCalldata(ctx, call.target, call.value, call.data);
  const gas = await client.estimateGas({ account: address, to: FRAMEWORK.delegationManager, data });
  // Orbit/Nitro chains fold the L1 data fee into gas; estimates can drift by submit time → 1.5× buffer.
  const hash = await w.sendTransaction({
    account: w.account!,
    chain: net.chain,
    to: FRAMEWORK.delegationManager,
    data,
    value: 0n,
    gas: (gas * 3n) / 2n,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  return { hash, status: receipt.status, gasUsed: receipt.gasUsed, receipt };
}

/** Run a call under a stored delegation: gate, simulate, optionally send. Returns the JSON result. */
export async function runDelegated(
  client: PublicClient,
  net: Network,
  rec: DelegationRecord,
  agent: Address,
  call: Call,
  opts: { dryRun: boolean },
) {
  const gate = await authorityGate(client, net, rec, agent);
  if (!gate.ok) fail(`authority_${gate.code}`, gate.reason, { scope: rec.scope, account: rec.account });
  const sim = await simulateRedeem(client, agent, rec.permissionContext, call);
  const base = {
    chain: net.name,
    path: rec.path,
    scope: rec.scope,
    account: rec.account,
    delegator: rec.delegator,
    delegationHash: rec.delegationHash,
    target: call.target,
    value: call.value.toString(),
  };
  if (sim) fail("simulation_failed", sim, base);
  if (opts.dryRun) return { status: "simulated", ...base };
  await ensureAgentGas(client, net, rec.account, agent, call);
  const r = await sendRedeem(client, net, rec.permissionContext, call);
  if (r.status !== "success") fail("reverted", `transaction reverted: ${r.hash}`, { tx: r.hash, ...base });
  return { status: "success", tx: r.hash, explorer: `${net.explorer}/tx/${r.hash}`, gasUsed: r.gasUsed.toString(), ...base, receipt: r.receipt };
}

/**
 * If the agent is low on gas, pull a refill: B3 `gas` delegation (periodic, recipient pinned to the agent)
 * or the B2 ERC-7715 budget. Silent no-op if neither exists or the agent has enough.
 */
export async function ensureAgentGas(client: PublicClient, net: Network, account: Address, agent: Address, _next?: Call) {
  const bal = await client.getBalance({ address: agent });
  const min = parseEther(DEFAULTS.minAgentGas);
  if (bal >= min) return;
  const refill = parseEther(DEFAULTS.minAgentGas) * 4n;
  const gasRec = loadDelegation(net.chainId, account, "gas");
  if (gasRec) {
    const call = { target: agent, value: refill, data: "0x" as Hex };
    const sim = await simulateRedeem(client, agent, gasRec.permissionContext, call);
    if (!sim) {
      log(`agent gas ${fmt(bal)} < ${DEFAULTS.minAgentGas}: refilling ${fmt(refill)} from the gas delegation`);
      await sendRedeem(client, net, gasRec.permissionContext, call);
      return;
    }
    log(`gas refill not possible now: ${sim}`);
  }
  const budget = loadBudget(net.chainId, account);
  if (budget) {
    const call = { target: agent, value: refill, data: "0x" as Hex };
    const sim = await simulateRedeem(client, agent, budget.context, call);
    if (!sim) {
      log(`agent gas ${fmt(bal)} < ${DEFAULTS.minAgentGas}: refilling ${fmt(refill)} from the 7715 budget`);
      await sendRedeem(client, net, budget.context, call);
      return;
    }
    log(`7715 refill not possible now: ${sim}`);
  }
  if (bal === 0n) fail("agent_no_gas", `the agent ${agent} has no TRUST for gas — send it a little TRUST or set up a gas refill`);
}

export { MODE_SINGLE_DEFAULT, encodeExecution };
