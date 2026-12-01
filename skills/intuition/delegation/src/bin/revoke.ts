/**
 * Revoke delegations on-chain. Always the user's decision; the agent can't revoke for them.
 *
 *  B3 — run by the user in their own terminal; asks for the private key at a hidden prompt (temporary
 *  vault, deleted at the end), like sign-eoa:
 *    node <skill>/delegation/run.mjs revoke --chain mainnet [--scope positions,create,gas]
 *  Disables every still-valid delegation of those scopes ever signed for this account (current and
 *  replaced ones), sent by the user's EOA (DelegationManager requires msg.sender == delegator).
 *
 *  If the account has too little TRUST for the fees, the agent's wallet first sends it just enough (the
 *  revocations themselves are always sent by the user's account).
 *
 *  B2 — revocation is signed by the smart account's owner in MetaMask, on the setup page
 *  (`run.mjs setup-server`). This command prints that instruction.
 *
 *  --wallet <ows wallet>   use an existing OWS wallet instead of the hidden prompt (advanced, tests)
 */
import type { Address } from "viem";
import { delegationManagerAbi } from "../core/abi.js";
import { publicClient } from "../core/client.js";
import { chainFlag, fail, fmt, log, main, out, parseArgs, str } from "../core/cli.js";
import { fromJson } from "../core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../core/networks.js";
import { agentWalletClient, userWalletClient, withUserWallet } from "../core/ows.js";
import { listAccounts, loadHistory, type DelegationRecord } from "../core/store.js";
import type { ScopeName } from "../core/scopes.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const client = publicClient(net);
  const scopes = (str(args, "scopes") ?? str(args, "scope") ?? "positions,create,gas").split(",").map((s) => s.trim()) as ScopeName[];
  for (const s of scopes) if (!["positions", "create", "gas"].includes(s)) fail("bad_argument", `unknown scope "${s}"`);

  // B2 accounts are managed from the page; detect them without asking for any key.
  const accountFlag = str(args, "account");
  const candidates: Address[] = accountFlag ? [accountFlag as Address] : listAccounts(net.chainId);
  for (const a of candidates) {
    const hist = loadHistory(net.chainId, a);
    // Only redirect when this account has B2 permissions and nothing B3 to revoke here.
    if (hist.some((r) => r.path === "b2") && !hist.some((r) => r.path === "b3"))
      if (accountFlag || candidates.length === 1)
        return out({
          status: "action_required",
          path: "b2",
          reason: "B2 permissions are revoked by the smart account's owner in MetaMask",
          next: `node <skill>/delegation/run.mjs setup-server --chain ${net.name}  → "Manage or stop"`,
        });
  }

  await withUserWallet(str(args, "wallet"), async (wallet) => {
    const account = wallet.address;
    const { client: w } = userWalletClient(net, wallet);

    const recs: DelegationRecord[] = scopes.flatMap((s) => loadHistory(net.chainId, account, s)).filter((r) => r.path === "b3");
    if (!recs.length) fail("no_delegation", `no B3 delegations on record for ${account} on ${net.name}`);
    // Fee sponsoring: revocations must come from the user's account (msg.sender == delegator). If it can't
    // pay — e.g. the agent spent its balance — the agent sends it exactly what the revocations need.
    const gasPrice = await client.getGasPrice();
    const need = gasPrice * 2n * 150_000n * BigInt(recs.length);
    const have = await client.getBalance({ address: account });
    let sponsored: string | null = null;
    if (have < need) {
      const agentW = agentWalletClient(net);
      const top = need - have;
      if ((await client.getBalance({ address: agentW.address })) <= top)
        fail("no_gas", `your account needs ${fmt(top)} TRUST more for the revocation fees and the agent can't cover it — send a little TRUST to ${account}, then run revoke again`);
      log(`your account can't pay the fees: the agent sends it ${fmt(top)} TRUST first…`);
      const h = await agentW.client.sendTransaction({ account: agentW.client.account!, chain: net.chain, to: account, value: top });
      await client.waitForTransactionReceipt({ hash: h });
      sponsored = fmt(top);
    }
    const results: Record<string, string> = {};
    for (const r of recs) {
      const key = `${r.scope}:${r.delegationHash.slice(0, 10)}`;
      const disabled = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [r.delegationHash] });
      if (disabled) {
        results[key] = "already revoked";
        continue;
      }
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
    const failed = Object.values(results).some((v) => v.startsWith("FAILED"));
    out({
      status: failed ? "partial" : "ok",
      chain: net.name,
      account,
      results,
      ...(sponsored ? { feesSponsoredByAgent: sponsored } : {}),
      ...(failed ? { next: "re-run revoke; if fees are the problem, send a little TRUST to the account" } : {}),
    });
  });
});
