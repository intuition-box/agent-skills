/**
 * B3 end-to-end: EOA upgraded via EIP-7702 with OWS, scoped delegations, agent actions, drain attempts,
 * gas refill, revocation. Runs against an anvil fork (default http://127.0.0.1:8545, chain from E2E_CHAIN).
 *
 *   anvil --fork-url https://rpc.intuition.systems/http --chain-id 1155 --hardfork prague
 *   node --import tsx test/e2e-b3.ts
 */
import * as ows from "@open-wallet-standard/core";
import { encodeFunctionData, parseEther, stringToHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { multiVaultAbi } from "../src/core/abi.js";
import { redeemCalldata } from "../src/core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../src/core/networks.js";
import { LIVE, check, done, fork, isolatedEnv, run } from "./harness.js";
import { owsToViemAccount } from "@open-wallet-standard/adapters/viem";
import { createWalletClient, http } from "viem";

const RPC = process.env.E2E_RPC ?? "http://127.0.0.1:8545";
const CHAIN = process.env.E2E_CHAIN ?? "mainnet";
const net = resolveNetwork(CHAIN);
const env = isolatedEnv({ INTUITION_RPC_URL: RPC, INTUITION_CHAIN: CHAIN });
const f = fork(RPC, net.chain);

async function simulateAsAgent(agent: Address, ctx: Hex, target: Address, value: bigint, data: Hex) {
  try {
    await f.client.call({ account: agent, to: FRAMEWORK.delegationManager, data: redeemCalldata(ctx, target, value, data) });
    return "ok";
  } catch (e: any) {
    return String(e?.shortMessage ?? e?.message ?? e);
  }
}

console.log(`B3 e2e on ${CHAIN} via ${RPC}`);

// 0. host + agent -------------------------------------------------------------------------------
const host = run(env, "detect-host");
check("detect-host returns all three options", host.status === "ok" && host.options?.length === 3, host);

const prov = run(env, "provision-agent");
check("provision-agent creates the agent wallet", prov.status === "ok" && prov.created === true, prov);
const agent = prov.agent as Address;
await f.fund(agent, LIVE ? "0.3" : "1");

// 1. user key imported in OWS (stands in for `ows wallet import --private-key`) -------------------
const pk = generatePrivateKey();
const user = privateKeyToAccount(pk).address;
ows.importWalletPrivateKey("sign-me", pk.slice(2), undefined, env.OWS_VAULT_PATH);
await f.fund(user, LIVE ? "3" : "20");
console.log(`  user ${user}\n  agent ${agent}`);

// 2. sign (non-interactive) ---------------------------------------------------------------------
const signed = run(env, "sign-eoa", "--wallet", "sign-me", "--cap-positions", "5", "--cap-create", "1", "--expiry-days", "30", "--gas-amount", "0.5", "--gas-days", "7", "--yes");
check("sign-eoa upgrades and signs 3 delegations", signed.status === "ok" && signed.upgrade?.upgraded === true && Object.keys(signed.delegations ?? {}).length === 3, signed);
const code = await f.client.getCode({ address: user });
check("EOA now delegates to EIP7702StatelessDeleGator", code?.toLowerCase() === ("0xef0100" + FRAMEWORK.eip7702StatelessDeleGatorImpl.slice(2)).toLowerCase(), code);

const again = run(env, "sign-eoa", "--wallet", "sign-me", "--scopes", "positions", "--cap-positions", "unlimited", "--expiry-days", "none", "--no-gas", "--yes");
check("re-signing on an upgraded EOA skips the upgrade", again.status === "ok" && again.upgrade?.upgraded === false, again);
check("re-signing reports the replaced delegation as still valid", again.previousStillValid === 1, again);
const noCap = run(env, "sign-eoa", "--wallet", "sign-me", "--scopes", "positions", "--expiry-days", "30", "--no-gas", "--yes");
check("non-interactive signing without an explicit cap is refused", noCap.status === "error" && noCap.code === "missing_argument", noCap);
const noKey = run(env, "sign-eoa", "--cap-positions", "1", "--cap-create", "1");
check("signing without --wallet outside a terminal is refused (key is only read from a TTY)", noKey.status === "error" && noKey.code === "needs_terminal", noKey);
// restore a capped positions delegation, revoking the two it replaces
const restored = run(env, "sign-eoa", "--wallet", "sign-me", "--scopes", "positions", "--cap-positions", "5", "--expiry-days", "30", "--no-gas", "--yes", "--revoke-previous");
check("--revoke-previous disables every replaced delegation", restored.status === "ok" && restored.revokedPrevious?.length === 2 && restored.previousStillValid === 0, restored);

// 3. agent actions --------------------------------------------------------------------------------
const label = `intuition-skill-e2e-${Date.now()}`;
const atom = run(env, "create-atoms", "--account", user, "--atom", label);
check("create-atoms succeeds as the user", atom.status === "success" && atom.creator === user, atom);
const termId = atom.termIds?.[0] as Hex;

const dep = run(env, "deposit", "--account", user, "--term", termId, "--assets", "1");
check("deposit succeeds", dep.status === "success", dep);
const shares = await f.client.readContract({ address: net.multiVault, abi: multiVaultAbi, functionName: "maxRedeem", args: [user, termId, 1n] }).catch(() => 0n);
check("shares credited to the user's EOA", shares > 0n, shares);

const wd = run(env, "withdraw", "--account", user, "--term", termId, "--all");
check("withdraw --all succeeds, TRUST back to the user", wd.status === "success" && wd.receiver === user, wd);

const dry = run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.5", "--dry-run");
check("--dry-run only simulates", dry.status === "simulated", dry);

// 4. drain / scope attempts (must all be rejected on-chain) ---------------------------------------
const { readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const ctxOf = (scope: string) => JSON.parse(readFileSync(join(env.INTUITION_HOME, "delegations", String(net.chainId), user.toLowerCase(), `${scope}.json`), "utf8")).permissionContext as Hex;
const pos = ctxOf("positions");
const mk = (fn: string, args: unknown[]) => encodeFunctionData({ abi: multiVaultAbi, functionName: fn as any, args: args as any });

const toAgent = await simulateAsAgent(agent, pos, net.multiVault, parseEther("0.5"), mk("deposit", [agent, termId, 1n, 0n]));
check("deposit with receiver = agent is rejected", /AllowedCalldataEnforcer/.test(toAgent), toAgent);
const redeemToAgent = await simulateAsAgent(agent, pos, net.multiVault, 0n, mk("redeem", [agent, termId, 1n, 1n, 0n]));
check("redeem to the agent is rejected", /AllowedCalldataEnforcer/.test(redeemToAgent), redeemToAgent);
const transfer = await simulateAsAgent(agent, pos, agent, parseEther("1"), "0x");
check("plain TRUST transfer under positions is rejected", /AllowedTargetsEnforcer|AllowedMethodsEnforcer/.test(transfer), transfer);
const otherMethod = await simulateAsAgent(agent, pos, net.multiVault, 0n, mk("approve", [agent, 7]));
check("other MultiVault method (approve) is rejected", /AllowedMethodsEnforcer/.test(otherMethod), otherMethod);
const overCap = await simulateAsAgent(agent, pos, net.multiVault, parseEther("6"), mk("deposit", [user, termId, 1n, 0n]));
check("deposit above the cumulative cap is rejected", /NativeTokenTransferAmountEnforcer|allowance-exceeded/.test(overCap), overCap);
const create = ctxOf("create");
const createOver = await simulateAsAgent(agent, create, net.multiVault, parseEther("2"), mk("createAtoms", [[stringToHex(label + "x")], [parseEther("2")]]));
check("creation above the create cap is rejected", /allowance-exceeded/.test(createOver), createOver);
const notAgent = await (async () => {
  try {
    await f.client.call({ account: user, to: FRAMEWORK.delegationManager, data: redeemCalldata(pos, net.multiVault, parseEther("0.1"), mk("deposit", [user, termId, 1n, 0n])) });
    return "ok";
  } catch (e: any) {
    return String(e?.shortMessage ?? e);
  }
})();
check("redemption by anyone but the agent is rejected", notAgent !== "ok", notAgent);

// 5. gas refill (periodic, recipient pinned to the agent) -----------------------------------------
const r1 = run(env, "refill-gas", "--account", user, "--amount", "0.4");
check("refill-gas within the period allowance succeeds", r1.status === "success", r1);
const r2 = run(env, "refill-gas", "--account", user, "--amount", "0.2", "--dry-run");
check("refill beyond the period allowance is rejected", r2.status === "error" && /transfer-amount-exceeded/.test(r2.reason ?? ""), r2);
const gasCtx = ctxOf("gas");
const gasElsewhere = await simulateAsAgent(agent, gasCtx, user, parseEther("0.01"), "0x");
check("gas delegation cannot pay anyone but the agent", /AllowedTargetsEnforcer/.test(gasElsewhere), gasElsewhere);
if (!LIVE) {
  await f.warp(7 * 86400 + 60);
  const r3 = run(env, "refill-gas", "--account", user, "--amount", "0.4", "--dry-run");
  check("refill allowance resets next period", r3.status === "simulated", r3);

  // 6. expiry (fork only: needs time travel) ---------------------------------------------------
  await f.warp(24 * 86400);
  const expired = run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run");
  check("expired delegation is refused by the authority gate", expired.status === "error" && expired.code === "authority_expired", expired);
  run(env, "sign-eoa", "--wallet", "sign-me", "--scopes", "positions,create", "--cap-positions", "5", "--cap-create", "1", "--expiry-days", "30", "--no-gas", "--yes");
}

// 7. status + revoke ----------------------------------------------------------------------------
const st = run(env, "status");
check("status lists the account with active delegations", st.status === "ok" && st.accounts?.[0]?.delegations?.positions?.state === "active", st);
const rv = run(env, "revoke", "--wallet", "sign-me", "--scope", "positions");
check("revoke (sent by the user's EOA) covers every positions delegation", rv.status === "ok" && Object.values(rv.results ?? {}).some((v: any) => /^revoked/.test(v)), rv);
const after = run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run");
check("revoked delegation is refused", after.status === "error" && after.code === "authority_revoked", after);
const noChain = run({ ...env, INTUITION_CHAIN: "" }, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run");
check("write commands require --chain", noChain.status === "error" && noChain.code === "missing_argument", noChain);

// emergency reset: clears the 7702 code, so nothing delegated by this account can execute
const reset = run(env, "revoke", "--wallet", "sign-me", "--reset");
check("revoke --reset clears the account's code", reset.status === "ok" && /tx/.test(reset.reset ?? ""), reset);
const afterReset = run(env, "create-atoms", "--account", user, "--atom", label + "-after-reset", "--dry-run");
check("after reset, even unrevoked delegations can't execute", afterReset.status === "error" && afterReset.code === "authority_not_executable", afterReset);

// 8. live: return leftovers to the funder -------------------------------------------------------
for (const name of ["sign-me", "e2e-agent"]) {
  const acct = owsToViemAccount(name, { chain: net.caip2, vaultPath: env.OWS_VAULT_PATH });
  const w = createWalletClient({ account: acct, chain: net.chain, transport: http(RPC) });
  await f.sweep({ address: acct.address, send: (to, value) => w.sendTransaction({ account: acct, chain: net.chain, to, value }) });
}

done();
