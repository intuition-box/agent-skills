/**
 * B3 setup — the user's own EOA acts as delegator after an EIP-7702 upgrade.
 * Run BY THE USER, in their own terminal (the agent gives them this one command):
 *
 *   node <skill>/delegation/run.mjs sign-eoa --chain mainnet
 *
 * The script asks for the limits first, then for the private key at a hidden prompt. The key is
 * imported into a throwaway OWS vault in a fresh temp directory, used to sign, and the directory is
 * deleted when the script ends — even on error. It never reaches the agent's vault, the environment,
 * the chat, or any file that outlives the run.
 *
 * Steps: domain check → limits → key → 7702 upgrade to EIP7702StatelessDeleGator if needed
 * (authorization signed by the user, transaction paid by the agent) → sign each scope with OWS →
 * verify (struct hash vs chain, ECDSA signer, ERC-1271) → save → offer to revoke the delegations these
 * replace (they stay valid on-chain otherwise).
 *
 * Flags:
 *   --scopes positions,create[,gas]       which delegations to sign (default positions,create; gas is proposed)
 *   --cap-positions <TRUST|unlimited>     cumulative TRUST the agent may deposit — required, no default
 *   --cap-create <TRUST|unlimited>        cumulative TRUST the agent may spend creating — required, no default
 *   --expiry-days <n|none>                default 30
 *   --gas-amount <TRUST> --gas-days <n>   recurring refill of the agent's gas (proposed: 1 TRUST / 7 days)
 *   --no-gas                              don't set up the refill
 *   --wallet <ows wallet>                 use an existing OWS wallet instead of the hidden prompt (advanced, tests)
 *   --yes                                 only with --wallet: skip prompts (all limits must be flags)
 *   --revoke-previous                     only with --yes: revoke the delegations this run replaces
 */
import type { Address } from "viem";
import { FRAMEWORK, resolveNetwork, type Network } from "../core/networks.js";
import { accountKind, assertDomain, publicClient } from "../core/client.js";
import { ask, bool, chainFlag, confirm, fail, fmt, isTty, log, main, out, parseArgs, parseTrust, str } from "../core/cli.js";
import { delegationHash, delegationTypedDataJson, fromJson, permissionContext, randomSalt, splitSignature, toJson, type Delegation } from "../core/delegation.js";
import { agentWalletClient, signAuthorization, signTypedDataJson, userWalletClient, withUserWallet, type UserWallet } from "../core/ows.js";
import { delegationManagerAbi } from "../core/abi.js";
import { DEFAULTS, buildScope, type ScopeName } from "../core/scopes.js";
import { loadAgentConfig, loadDelegation, loadHistory, saveDelegation, type DelegationRecord } from "../core/store.js";
import { checkSignedDelegation } from "../core/verify.js";

const DAY = 86_400;

/** Flag value, or an interactive answer (re-asked until valid). No silent defaults for limits. */
async function choose<T>(label: string, flag: string | undefined, interactive: boolean, def: string | undefined, parse: (v: string) => T): Promise<T> {
  if (flag !== undefined) return parse(flag);
  if (!interactive) return fail("missing_argument", `${label}: pass it explicitly in non-interactive runs`);
  for (;;) {
    const answer = await ask(label, def);
    try {
      return parse(answer);
    } catch (e: any) {
      log(`  ${e?.message ?? e}`);
    }
  }
}

const capParser = (label: string) => (v: string) => {
  const t = v.trim().toLowerCase();
  if (!t) fail("bad_argument", `${label}: enter a TRUST amount, or "unlimited"`);
  if (t === "unlimited" || t === "none") return null;
  const wei = parseTrust(t, label);
  if (wei === 0n) fail("bad_argument", `${label}: must be greater than 0`);
  return wei;
};
const daysParser = (v: string) => {
  if (v.toLowerCase() === "none") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 3650) fail("bad_argument", `expiry days must be 1–3650 or "none", got "${v}"`);
  return n;
};

/** An "unlimited" answer is confirmed explicitly, because it lets the agent spend the whole balance. */
async function confirmUnlimited(label: string, cap: bigint | null, interactive: boolean) {
  if (cap !== null || !interactive) return;
  log(`  "${label}" unlimited: the agent could spend this account's whole TRUST balance on it, until you revoke.`);
  if (!(await confirm("  Keep it unlimited?"))) fail("cancelled", "nothing was signed — run again and enter a limit");
}

async function upgradeIfNeeded(net: Network, wallet: UserWallet, account: Address) {
  const client = publicClient(net);
  const kind = await accountKind(client, account);
  if (kind === "7702-delegator") return { upgraded: false, tx: null };
  if (kind === "7702-other")
    fail("account_delegated_elsewhere", `${account} already delegates (EIP-7702) to another contract — not overwriting it. Use B2 or reset it from your wallet first.`);
  if (kind !== "eoa") fail("not_an_eoa", `${account} is a contract (${kind}); B3 needs a plain EOA — use B2`);

  const agent = agentWalletClient(net);
  const agentBal = await client.getBalance({ address: agent.address });
  if (agentBal === 0n) fail("agent_no_gas", `the agent ${agent.address} pays for the upgrade but has no TRUST on ${net.name} — send it ~0.1 first`);

  const nonce = await client.getTransactionCount({ address: account });
  const sig = signAuthorization(wallet, net, FRAMEWORK.eip7702StatelessDeleGatorImpl, nonce);
  const { r, s, yParity } = splitSignature(("0x" + sig.signature.replace(/^0x/, "")) as `0x${string}`, sig.recoveryId);
  const authorizationList = [{ address: FRAMEWORK.eip7702StatelessDeleGatorImpl, chainId: net.chainId, nonce, r, s, yParity }];
  log(`  sending the EIP-7702 upgrade (paid by the agent ${agent.address})…`);
  const est = await client
    .estimateGas({ account: agent.address, to: agent.address, value: 0n, authorizationList } as any)
    .catch(() => 60_000n);
  const gas = (est > 46_000n ? est : 46_000n) * 2n;
  const hash = await agent.client.sendTransaction({
    account: agent.client.account!,
    chain: net.chain,
    to: agent.address,
    value: 0n,
    gas,
    authorizationList,
  } as any);
  const rc = await client.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") fail("upgrade_reverted", `upgrade transaction reverted: ${hash}`);
  if ((await accountKind(client, account)) !== "7702-delegator") fail("upgrade_failed", `upgrade ${hash} mined but ${account} does not point at the DeleGator`);
  return { upgraded: true, tx: hash };
}

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const walletFlag = str(args, "wallet");
  if (bool(args, "yes") && !walletFlag) fail("bad_argument", "--yes needs --wallet; the default flow is interactive and asks for your key itself");
  const interactive = !bool(args, "yes");
  if (interactive && !isTty()) fail("needs_terminal", "run this in your own terminal: it asks for your limits and your private key");
  const client = publicClient(net);

  const agentCfg = loadAgentConfig();
  if (!agentCfg) fail("no_agent", "run provision-agent first (it creates the agent wallet the delegations are granted to)");
  const agent = agentCfg!.address;

  log(`\nB3 setup on Intuition ${net.name} (chain ${net.chainId}) — agent ${agent}\n`);
  await assertDomain(client, net);

  // What to sign ----------------------------------------------------------------------------
  let scopes = (str(args, "scopes") ?? "positions,create").split(",").map((s) => s.trim()) as ScopeName[];
  for (const s of scopes) if (!["positions", "create", "gas"].includes(s)) fail("bad_argument", `unknown scope "${s}"`);

  log("The agent will be able to act on Intuition for your account, within the limits you set now:");
  log("  positions — deposit into and withdraw from vaults; shares and withdrawn TRUST always go to your account.");
  log("              The limit counts TRUST deposited. Withdrawals aren't counted: the agent can withdraw any");
  log("              position of this account (the TRUST comes back to you, minus exit fees).");
  log("  create    — create atoms and triples, registered as created by your account. The limit counts TRUST spent.\n");

  const capPositions = scopes.includes("positions")
    ? await choose("Max total TRUST the agent may deposit (an amount, or 'unlimited'):", str(args, "cap-positions"), interactive, undefined, capParser("cap-positions"))
    : null;
  if (scopes.includes("positions")) await confirmUnlimited("deposit", capPositions, interactive);
  const capCreate = scopes.includes("create")
    ? await choose("Max total TRUST the agent may spend creating atoms/triples (an amount, or 'unlimited'):", str(args, "cap-create"), interactive, undefined, capParser("cap-create"))
    : null;
  if (scopes.includes("create")) await confirmUnlimited("create", capCreate, interactive);
  const expiryDays = await choose("Permissions expire after how many days (or 'none')?", str(args, "expiry-days"), interactive, String(DEFAULTS.expiryDays), daysParser);
  const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const expiresAt = expiryDays === null ? null : chainNow + expiryDays * DAY;

  // Gas refill (proposed, optional) -----------------------------------------------------------
  let gasAmount: bigint | null = null;
  let gasDays = DEFAULTS.gasPeriodDays;
  if (bool(args, "no-gas")) scopes = scopes.filter((s) => s !== "gas");
  else if (str(args, "gas-amount") || scopes.includes("gas")) {
    gasAmount = parseTrust(str(args, "gas-amount") ?? DEFAULTS.gasPeriodAmount, "gas-amount");
    gasDays = Number(str(args, "gas-days") ?? DEFAULTS.gasPeriodDays);
    if (!scopes.includes("gas")) scopes.push("gas");
  } else if (interactive) {
    log("\nThe agent pays the network fee for every action. It can refill itself from your account, only to its");
    log(`own address, up to a fixed amount per period (recommended ${DEFAULTS.gasPeriodAmount} TRUST every ${DEFAULTS.gasPeriodDays} days). Otherwise you top it up by hand.`);
    if (await confirm("Set up the recurring gas refill?")) {
      gasAmount = await choose("TRUST per period:", undefined, true, DEFAULTS.gasPeriodAmount, (v) => {
        const w = parseTrust(v, "gas amount");
        if (w === 0n) fail("bad_argument", "must be greater than 0");
        return w;
      });
      gasDays = await choose("Period in days:", undefined, true, String(DEFAULTS.gasPeriodDays), (v) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n <= 0 || n > 365) fail("bad_argument", "a whole number of days, 1–365");
        return n;
      });
      scopes.push("gas");
    }
  }
  if (scopes.includes("gas") && (!Number.isInteger(gasDays) || gasDays <= 0 || gasDays > 365)) fail("bad_argument", "gas period must be a whole number of days, 1–365");
  if (scopes.includes("gas") && gasAmount === 0n) fail("bad_argument", "gas amount must be greater than 0");

  const summary = {
    chain: net.name,
    agent,
    scopes,
    capPositions: !scopes.includes("positions") ? "—" : capPositions === null ? "UNLIMITED" : `${fmt(capPositions)} TRUST`,
    capCreate: !scopes.includes("create") ? "—" : capCreate === null ? "UNLIMITED" : `${fmt(capCreate)} TRUST`,
    expires: expiresAt === null ? "never (only revoking stops it)" : new Date(expiresAt * 1000).toISOString(),
    gasRefill: scopes.includes("gas") ? `${fmt(gasAmount!)} TRUST every ${gasDays} days, only to the agent` : "none (manual top-up)",
  };
  log("\nYou are about to sign:\n" + JSON.stringify(summary, null, 2) + "\n");

  await withUserWallet(walletFlag, async (wallet) => {
    const account = wallet.address;
    if (account.toLowerCase() === agent.toLowerCase()) fail("bad_argument", "your wallet cannot be the agent's wallet");
    log(`Your account: ${account}`);
    if (interactive && !(await confirm("Sign these permissions for this account?"))) fail("cancelled", "nothing was signed");

    // 1. EIP-7702 upgrade --------------------------------------------------------------------
    log("\n▸ Smart-account check (EIP-7702 → EIP7702StatelessDeleGator)");
    const upgrade = await upgradeIfNeeded(net, wallet, account);
    log(upgrade.upgraded ? `  ✓ upgraded in ${upgrade.tx}` : "  ✓ already upgraded");

    // 2. Sign + verify + save -----------------------------------------------------------------
    const saved: Record<string, unknown> = {};
    const replaced: DelegationRecord[] = [];
    for (const scope of scopes) {
      const { caveats, summary: scopeSummary } = buildScope(scope, "b3", {
        account,
        multiVault: net.multiVault,
        capWei: scope === "positions" ? capPositions : scope === "create" ? capCreate : null,
        expiresAt,
        agent,
        gasPeriodAmountWei: gasAmount ?? undefined,
        gasPeriodSeconds: gasDays * DAY,
        now: chainNow,
      });
      const d: Delegation = { delegate: agent, delegator: account, authority: FRAMEWORK.rootAuthority, caveats, salt: randomSalt(), signature: "0x" };
      d.signature = signTypedDataJson(wallet, net, delegationTypedDataJson(d, net.chainId));
      const v = await checkSignedDelegation(client, net, d);
      if (!v.hashMatchesChain) fail("verify_failed", `${scope}: local struct hash differs from DelegationManager.getDelegationHash`);
      if (v.ecdsaSigner?.toLowerCase() !== account.toLowerCase()) fail("verify_failed", `${scope}: signature does not recover to ${account}`);
      if (!v.erc1271Ok) fail("verify_failed", `${scope}: ${account}.isValidSignature rejected the signature`);
      const rec: DelegationRecord = {
        version: 1,
        kind: "delegation",
        path: "b3",
        scope,
        chainId: net.chainId,
        account,
        delegator: account,
        delegate: agent,
        delegationManager: FRAMEWORK.delegationManager,
        delegationHash: delegationHash(d),
        permissionContext: permissionContext([d]),
        summary: scopeSummary,
        delegation: toJson(d),
        createdAt: new Date().toISOString(),
      };
      saved[scope] = { file: saveDelegation(rec), hash: rec.delegationHash };
      log(`  ✓ ${scope} signed and verified`);
    }

    // 3. Earlier delegations (any scope) stay valid on-chain until revoked — including ones that were
    //    only suspended because the account's 7702 code was cleared: this upgrade revives them. ----
    //    Normally only replaced (non-current) ones are listed. When this run (re-)upgraded the account,
    //    e.g. after a wallet cleared its code, the current ones of other scopes are listed too: they
    //    were suspended, and the upgrade just revived them.
    const newHashes = new Set(Object.values(saved).map((v: any) => String(v.hash).toLowerCase()));
    const current = new Set(
      (["positions", "create", "gas"] as const)
        .map((sc) => loadDelegation(net.chainId, account, sc)?.delegationHash.toLowerCase())
        .filter((h): h is string => Boolean(h)),
    );
    for (const old of loadHistory(net.chainId, account)) {
      if (old.path !== "b3" || newHashes.has(old.delegationHash.toLowerCase())) continue;
      if (!upgrade.upgraded && current.has(old.delegationHash.toLowerCase())) continue;
      if (old.summary.expiresAt !== null && old.summary.expiresAt <= chainNow) continue;
      const off = await client.readContract({ address: FRAMEWORK.delegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [old.delegationHash] });
      if (!off) replaced.push(old);
    }
    const revokedPrevious: string[] = [];
    if (replaced.length) {
      log(`\n${replaced.length} earlier permission(s) of this account are still valid on-chain:`);
      for (const r of replaced)
        log(`  ${r.scope} ${r.delegationHash.slice(0, 10)}… cap ${r.summary.capWei ? fmt(BigInt(r.summary.capWei)) + " TRUST" : "UNLIMITED"}, ${r.summary.expiresAt ? "expires " + new Date(r.summary.expiresAt * 1000).toISOString() : "no expiry"}`);
      const doRevoke = interactive
        ? ["y", "yes"].includes((await ask("Revoke them now? Recommended (your account pays a tiny fee) (yes/no)", "yes")).toLowerCase())
        : bool(args, "revoke-previous");
      if (doRevoke) {
        const { client: w } = userWalletClient(net, wallet);
        for (const old of replaced) {
          const hash = await w.writeContract({
            account: w.account!,
            chain: net.chain,
            address: FRAMEWORK.delegationManager,
            abi: delegationManagerAbi,
            functionName: "disableDelegation",
            args: [fromJson(old.delegation)],
          });
          await client.waitForTransactionReceipt({ hash });
          revokedPrevious.push(old.delegationHash);
          log(`  ✓ revoked earlier ${old.scope} ${old.delegationHash.slice(0, 10)}…`);
        }
      } else log("  Left as is. Revoke them later with: run.mjs revoke");
    }

    log(wallet.ephemeral ? "\nDone. Your key was only held in a temporary vault, now deleted.\n" : "\nDone.\n");
    out({
      status: "ok",
      chain: net.name,
      path: "b3",
      account,
      agent,
      upgrade,
      delegations: saved,
      previousStillValid: replaced.length - revokedPrevious.length,
      revokedPrevious,
      keyHandling: wallet.ephemeral ? "temporary vault, deleted" : `existing OWS wallet "${wallet.name}"`,
    });
  });
});
