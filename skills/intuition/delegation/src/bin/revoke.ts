/**
 * Revoke delegations on-chain. Always the user's decision; the agent can't revoke for them.
 *
 *  B3 — run by the user in their own terminal; asks for the private key at a hidden prompt (temporary
 *  vault, deleted at the end), like sign-eoa:
 *    node <skill>/delegation/run.mjs revoke --chain mainnet [--scope positions,create,gas]
 *  Disables every still-valid delegation of those scopes ever signed for this account (current and
 *  replaced ones), sent by the user's EOA (DelegationManager requires msg.sender == delegator).
 *
 *    node <skill>/delegation/run.mjs revoke --chain mainnet --reset
 *  Emergency switch: resets the EOA's EIP-7702 code to nothing. With no code, no delegation of this
 *  account can execute any more. The reset authorization is signed by the user; if the EOA has no TRUST
 *  left for the fee, the agent's wallet submits it (submitting can only remove the agent's own access).
 *
 *  B2 — revocation is signed by the smart account's owner in MetaMask, on the setup page
 *  (`run.mjs setup-server`). This command prints that instruction.
 *
 *  --wallet <ows wallet>   use an existing OWS wallet instead of the hidden prompt (advanced, tests)
 */
import { zeroAddress, type Address } from "viem";
import { delegationManagerAbi } from "../core/abi.js";
import { accountKind, publicClient } from "../core/client.js";
import { bool, chainFlag, fail, log, main, out, parseArgs, str } from "../core/cli.js";
import { fromJson, splitSignature } from "../core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../core/networks.js";
import { agentWalletClient, signAuthorization, userWalletClient, withUserWallet } from "../core/ows.js";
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
    if (loadHistory(net.chainId, a).some((r) => r.path === "b2"))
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

    if (bool(args, "reset")) {
      const kind = await accountKind(client, account);
      if (kind === "eoa") return out({ status: "ok", chain: net.name, account, reset: "nothing to reset — the account has no code" });
      const bal = await client.getBalance({ address: account });
      const selfPay = bal >= (await client.getGasPrice()) * 200_000n;
      const nonce = (await client.getTransactionCount({ address: account })) + (selfPay ? 1 : 0);
      const sig = signAuthorization(wallet, net, zeroAddress, nonce);
      const { r, s, yParity } = splitSignature(("0x" + sig.signature.replace(/^0x/, "")) as `0x${string}`, sig.recoveryId);
      const authorizationList = [{ address: zeroAddress, chainId: net.chainId, nonce, r, s, yParity }];
      const payer: any = selfPay ? w : agentWalletClient(net).client;
      log(`sending the EIP-7702 reset (fee paid by ${selfPay ? "your account" : "the agent"})…`);
      const hash = await payer.sendTransaction({ account: payer.account!, chain: net.chain, to: account, value: 0n, gas: 120_000n, authorizationList } as any);
      const rc = await client.waitForTransactionReceipt({ hash });
      const after = await accountKind(client, account);
      if (rc.status !== "success" || after !== "eoa") fail("reset_failed", `reset ${hash} did not clear the account's code (now: ${after})`);
      return out({ status: "ok", chain: net.name, account, reset: `${net.explorer}/tx/${hash}`, effect: "no delegation of this account can execute any more; sign-eoa upgrades it again if needed" });
    }

    const recs: DelegationRecord[] = scopes.flatMap((s) => loadHistory(net.chainId, account, s)).filter((r) => r.path === "b3");
    if (!recs.length) fail("no_delegation", `no B3 delegations on record for ${account} on ${net.name}`);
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
      ...(failed ? { next: "if the account has no TRUST for fees, run `revoke --reset` (the agent pays that fee)" } : {}),
    });
  });
});
