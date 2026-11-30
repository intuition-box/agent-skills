/**
 * Revoke delegations on-chain.
 *  B3: the user's EOA calls DelegationManager.disableDelegation itself (msg.sender == delegator).
 *      Needs the key in OWS again, and a tiny bit of TRUST on the EOA for gas:
 *        ows wallet import --name sign-me --private-key
 *        node <skill>/delegation/run.mjs revoke --chain mainnet --wallet sign-me [--scope positions,create,gas]
 *        ows wallet delete --wallet sign-me --confirm
 *  B2: revocation is signed by the smart account's owner in MetaMask — use the setup page's
 *      "Revoke / exit" panel (`run.mjs setup-server`). This command prints that instruction.
 * The agent cannot revoke on the user's behalf, by design.
 */
import type { Address } from "viem";
import { delegationManagerAbi } from "../core/abi.js";
import { publicClient } from "../core/client.js";
import { fail, log, main, needAddress, out, parseArgs, str } from "../core/cli.js";
import { fromJson } from "../core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../core/networks.js";
import { evmAddress, userWalletClient } from "../core/ows.js";
import { loadDelegation, type DelegationRecord } from "../core/store.js";
import type { ScopeName } from "../core/scopes.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(str(args, "chain"));
  const client = publicClient(net);
  const wallet = str(args, "wallet");
  const account: Address = wallet ? evmAddress(wallet) : needAddress(args, "account");
  const scopes = (str(args, "scope") ?? "positions,create,gas").split(",") as ScopeName[];

  const recs = scopes.map((s) => loadDelegation(net.chainId, account, s)).filter((r): r is DelegationRecord => r !== null);
  if (!recs.length) fail("no_delegation", `no delegations on record for ${account} on ${net.name}`);

  if (recs.some((r) => r.path === "b2"))
    return out({
      status: "action_required",
      path: "b2",
      reason: "B2 delegations are revoked by the smart account's owner in MetaMask",
      next: `node <skill>/delegation/run.mjs setup-server --chain ${net.name}  → "Revoke / exit" panel`,
    });

  if (!wallet) fail("missing_argument", "--wallet <OWS wallet with the user's key> (B3 revocation is sent by the user's own account)");
  const { client: w } = userWalletClient(net, wallet!);
  const results: Record<string, string> = {};
  for (const r of recs) {
    const disabled = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [r.delegationHash] });
    if (disabled) {
      results[r.scope] = "already revoked";
      continue;
    }
    log(`revoking ${r.scope}…`);
    const hash = await w.writeContract({
      account: w.account!,
      chain: net.chain,
      address: FRAMEWORK.delegationManager,
      abi: delegationManagerAbi,
      functionName: "disableDelegation",
      args: [fromJson(r.delegation)],
    });
    const rc = await client.waitForTransactionReceipt({ hash });
    results[r.scope] = rc.status === "success" ? `revoked ${net.explorer}/tx/${hash}` : `FAILED ${hash}`;
  }
  out({ status: "ok", chain: net.name, account, results, next: `ows wallet delete --wallet ${wallet} --confirm` });
});
