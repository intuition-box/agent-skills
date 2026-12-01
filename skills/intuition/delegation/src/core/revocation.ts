/**
 * B3 revocation, shared by `revoke` and `sign-eoa`. `disableDelegation` must be sent by the delegator
 * (the user's EOA) — it works whether or not the account currently has 7702 code.
 */
import type { PublicClient } from "viem";
import { delegationManagerAbi } from "./abi.js";
import { fail, fmt, log } from "./cli.js";
import { fromJson } from "./delegation.js";
import { FRAMEWORK, type Network } from "./networks.js";
import { agentWalletClient, userWalletClient, type UserWallet } from "./ows.js";
import type { DelegationRecord } from "./store.js";

/** Records that can still execute (not disabled, not expired at chain time). */
export async function stillValid(client: PublicClient, recs: DelegationRecord[]): Promise<DelegationRecord[]> {
  const now = (await client.getBlock({ blockTag: "latest" })).timestamp;
  const out: DelegationRecord[] = [];
  for (const r of recs) {
    if (r.summary.expiresAt !== null && BigInt(r.summary.expiresAt) <= now) continue;
    const off = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [r.delegationHash] });
    if (!off) out.push(r);
  }
  return out;
}

/**
 * Revoke `recs` from the user's account. If the account can't pay the fees, the agent's wallet first sends
 * it exactly what is needed (it never sends the revocations itself). Each revocation is attempted
 * independently; failures are reported, not thrown.
 */
export async function revokeFromAccount(
  client: PublicClient,
  net: Network,
  wallet: UserWallet,
  recs: DelegationRecord[],
  opts: { reserveAgentWei?: bigint; noGasNext?: string } = {},
) {
  const results: Record<string, string> = {};
  if (!recs.length) return { results, sponsored: null as string | null, failed: false };

  const need = (await client.getGasPrice()) * 2n * 150_000n * BigInt(recs.length);
  const have = await client.getBalance({ address: wallet.address });
  let sponsored: string | null = null;
  if (have < need) {
    const top = need - have;
    try {
      const agentW = agentWalletClient(net);
      // Keep what the agent still needs afterwards (e.g. the upgrade it pays next) plus this transfer's fee.
      const reserve = (opts.reserveAgentWei ?? 0n) + (await client.getGasPrice()) * 2n * 21_000n;
      if ((await client.getBalance({ address: agentW.address })) < top + reserve) throw new Error("agent balance too low");
      log(`your account can't pay the revocation fees: the agent sends it ${fmt(top)} TRUST first…`);
      const h = await agentW.client.sendTransaction({ account: agentW.client.account!, chain: net.chain, to: wallet.address, value: top });
      await client.waitForTransactionReceipt({ hash: h });
      sponsored = fmt(top);
    } catch (e: any) {
      fail("no_gas", `your account needs ${fmt(top)} TRUST more for the revocation fees and the agent couldn't cover it (${e?.shortMessage ?? e?.message ?? e}) — send a little TRUST to ${wallet.address}, then ${opts.noGasNext ?? "run revoke again"}`);
    }
  }

  const { client: w } = userWalletClient(net, wallet);
  for (const r of recs) {
    const key = `${r.scope}:${r.delegationHash.slice(0, 10)}`;
    log(`revoking ${key}…`);
    try {
      const hash = await w.writeContract({
        account: w.account!,
        chain: net.chain,
        address: FRAMEWORK.delegationManager,
        abi: delegationManagerAbi,
        functionName: "disableDelegation",
        args: [fromJson(r.delegation)],
      });
      const rc = await client.waitForTransactionReceipt({ hash });
      results[key] = rc.status === "success" ? `revoked ${net.explorer}/tx/${hash}` : `FAILED ${hash}`;
    } catch (e: any) {
      results[key] = `FAILED: ${e?.shortMessage ?? e?.message ?? e}`;
    }
  }
  return { results, sponsored, failed: Object.values(results).some((v) => v.startsWith("FAILED")) };
}
