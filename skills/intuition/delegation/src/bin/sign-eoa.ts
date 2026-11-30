/**
 * B3 setup — the user's own EOA acts as delegator after an EIP-7702 upgrade.
 * Run BY THE USER in their own terminal, while their key is temporarily imported in OWS:
 *
 *   ows wallet import --name sign-me --private-key        # hidden prompt; never paste the key in the chat
 *   node <skill>/delegation/run.mjs sign-eoa --chain mainnet --wallet sign-me
 *   ows wallet delete --wallet sign-me --confirm
 *
 * Steps: domain check → 7702 upgrade to EIP7702StatelessDeleGator if needed (authorization signed by the
 * user's key, transaction sent and paid by the agent) → for each scope: show what it allows, sign with
 * OWS, verify (struct hash vs chain, ECDSA signer, ERC-1271) → save to ~/.intuition/delegations.
 *
 * Flags (all optional when run interactively; required in non-interactive runs):
 *   --scopes positions,create[,gas]     which delegations to sign (default: positions,create + gas prompt)
 *   --cap-positions <TRUST|none>        cumulative TRUST the agent may deposit (none = no cap)
 *   --cap-create <TRUST|none>           cumulative TRUST the agent may spend creating atoms/triples
 *   --expiry-days <n|none>              default 30
 *   --gas-amount <TRUST> --gas-days <n> recurring refill of the agent's gas (default 1 TRUST / 7 days)
 *   --yes                               skip the final confirmation (non-interactive)
 */
import { parseEther, type Address } from "viem";
import { FRAMEWORK, resolveNetwork, type Network } from "../core/networks.js";
import { accountKind, assertDomain, publicClient } from "../core/client.js";
import { ask, bool, confirm, fail, fmt, isTty, log, main, out, parseArgs, parseTrust, str } from "../core/cli.js";
import { delegationHash, delegationTypedDataJson, permissionContext, randomSalt, splitSignature, toJson, type Delegation } from "../core/delegation.js";
import { agentWalletClient, evmAddress, signAuthorization, signTypedDataJson } from "../core/ows.js";
import { DEFAULTS, buildScope, type ScopeName } from "../core/scopes.js";
import { loadAgentConfig, saveDelegation, type DelegationRecord } from "../core/store.js";
import { checkSignedDelegation } from "../core/verify.js";

const DAY = 86_400;

async function choose<T>(label: string, flag: string | undefined, interactive: boolean, def: string, parse: (v: string) => T): Promise<T> {
  if (flag !== undefined) return parse(flag);
  if (!interactive) return fail("missing_argument", `${label}: pass it explicitly in non-interactive runs`);
  return parse(await ask(label, def));
}

const capParser = (label: string) => (v: string) => (v.toLowerCase() === "none" ? null : parseTrust(v, label));
const daysParser = (v: string) => {
  if (v.toLowerCase() === "none") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 3650) fail("bad_argument", `expiry days must be 1–3650 or "none", got "${v}"`);
  return n;
};

async function upgradeIfNeeded(net: Network, wallet: string, account: Address) {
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
  const net = resolveNetwork(str(args, "chain"));
  const wallet = str(args, "wallet") ?? fail("missing_argument", "--wallet <OWS wallet holding YOUR key, imported for this session>");
  const interactive = isTty() && !bool(args, "yes");
  const client = publicClient(net);

  const agentCfg = loadAgentConfig();
  if (!agentCfg) fail("no_agent", "run provision-agent first (it creates the agent wallet the delegations are granted to)");
  const agent = agentCfg!.address;
  const account = evmAddress(wallet);
  if (account.toLowerCase() === agent.toLowerCase()) fail("bad_argument", "the user's wallet cannot be the agent's wallet");

  log(`\nB3 setup on Intuition ${net.name} (chain ${net.chainId})\n  your account: ${account}\n  agent:        ${agent}\n`);
  await assertDomain(client, net);

  // What to sign ----------------------------------------------------------------------------
  let scopes = (str(args, "scopes") ?? "positions,create").split(",").map((s) => s.trim()) as ScopeName[];
  for (const s of scopes) if (!["positions", "create", "gas"].includes(s)) fail("bad_argument", `unknown scope "${s}"`);

  log("The agent will be able to act on Intuition for this account, within these limits:");
  log("  positions — deposit into and withdraw from vaults; shares and withdrawn TRUST always go to your account.");
  log("  create    — create atoms and triples; they are registered as created by your account.\n");

  const capPositions = scopes.includes("positions")
    ? await choose("Max total TRUST the agent may deposit (a number, or none):", str(args, "cap-positions"), interactive, "none", capParser("cap-positions"))
    : null;
  const capCreate = scopes.includes("create")
    ? await choose("Max total TRUST the agent may spend creating atoms/triples (a number, or none):", str(args, "cap-create"), interactive, "none", capParser("cap-create"))
    : null;
  const expiryDays = await choose("Delegations expire after how many days (or none)?", str(args, "expiry-days"), interactive, String(DEFAULTS.expiryDays), daysParser);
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
    log("\nThe agent pays gas for every action. It can refill itself from your account, only to its own address,");
    log(`up to a fixed amount per period (recommended ${DEFAULTS.gasPeriodAmount} TRUST every ${DEFAULTS.gasPeriodDays} days). Otherwise you top it up by hand.`);
    if (await confirm("Set up the recurring gas refill?")) {
      gasAmount = parseTrust(await ask("TRUST per period:", DEFAULTS.gasPeriodAmount), "gas amount");
      gasDays = Number(await ask("Period in days:", String(DEFAULTS.gasPeriodDays)));
      scopes.push("gas");
    }
  }
  if (scopes.includes("gas") && (!Number.isInteger(gasDays) || gasDays <= 0)) fail("bad_argument", "gas period must be a whole number of days");

  // Summary + confirmation ------------------------------------------------------------------
  const summary = {
    chain: net.name,
    account,
    agent,
    scopes,
    capPositions: capPositions === null ? "none" : fmt(capPositions),
    capCreate: capCreate === null ? "none" : fmt(capCreate),
    expires: expiresAt === null ? "never (revoke to stop)" : new Date(expiresAt * 1000).toISOString(),
    gasRefill: scopes.includes("gas") ? `${fmt(gasAmount!)} TRUST / ${gasDays} days` : "none (manual top-up)",
  };
  log("\nAbout to sign:\n" + JSON.stringify(summary, null, 2));
  if (interactive && !(await confirm("\nSign these delegations?"))) fail("cancelled", "nothing was signed");

  // 1. EIP-7702 upgrade ----------------------------------------------------------------------
  log("\n▸ Smart-account check (EIP-7702 → EIP7702StatelessDeleGator)");
  const upgrade = await upgradeIfNeeded(net, wallet, account);
  log(upgrade.upgraded ? `  ✓ upgraded in ${upgrade.tx}` : "  ✓ already upgraded");

  // 2. Sign + verify + save -------------------------------------------------------------------
  const saved: Record<string, unknown> = {};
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

  log(`\nDone. Now remove your key from OWS:\n  ows wallet delete --wallet ${wallet} --confirm\n`);
  out({ status: "ok", chain: net.name, path: "b3", account, agent, upgrade, delegations: saved, next: `ows wallet delete --wallet ${wallet} --confirm` });
});
