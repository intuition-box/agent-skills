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
import { withUserWallet } from "../core/ows.js";
import { revokeFromAccount, stillValid } from "../core/revocation.js";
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

    const all: DelegationRecord[] = scopes.flatMap((sc) => loadHistory(net.chainId, account, sc)).filter((r) => r.path === "b3");
    if (!all.length) fail("no_delegation", `no B3 delegations on record for ${account} on ${net.name}`);
    const valid = await stillValid(client, all);
    if (!valid.length) return out({ status: "ok", chain: net.name, account, results: {}, note: "nothing to revoke — every delegation on record is already revoked or expired" });
    const { results, sponsored, failed } = await revokeFromAccount(client, net, wallet, valid);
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
