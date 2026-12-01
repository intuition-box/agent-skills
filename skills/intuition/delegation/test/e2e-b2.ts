/**
 * B2 end-to-end, headless: the page's flow code (src/core/b2flow.ts) driven by a local owner key instead
 * of MetaMask, through the real setup server API. The ERC-7715 grant is reproduced with an equivalent
 * native-token-periodic delegation from the 7702-upgraded owner EOA (what MetaMask produces).
 *
 *   anvil --fork-url https://rpc.intuition.systems/http --chain-id 1155 --hardfork prague   (or the testnet RPC, 13579)
 *   E2E_CHAIN=mainnet node --import tsx test/e2e-b2.ts
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, parseEther, stringToHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { multiVaultAbi } from "../src/core/abi.js";
import {
  approveSmartAccount,
  deploySmartAccount,
  removeApproval,
  revokeDelegation,
  signScope,
  withdrawFromSmartAccount,
  type OwnerWallet,
} from "../src/core/b2flow.js";
import { accountKind, supportsCreateFor } from "../src/core/client.js";
import { delegationTypedDataJson, permissionContext, randomSalt, redeemCalldata, toJson, type Delegation } from "../src/core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../src/core/networks.js";
import { caveat } from "../src/core/scopes.js";
import { LIVE, ROOT, check, done, fork, isolatedEnv, run } from "./harness.js";
import { owsToViemAccount } from "@open-wallet-standard/adapters/viem";

const RPC = process.env.E2E_RPC ?? "http://127.0.0.1:8545";
const CHAIN = process.env.E2E_CHAIN ?? "mainnet";
const net = resolveNetwork(CHAIN);
const env = isolatedEnv({ INTUITION_RPC_URL: RPC, INTUITION_CHAIN: CHAIN });
const f = fork(RPC, net.chain);
const client = createPublicClient({ chain: net.chain, transport: http(RPC) }) as PublicClient;

/** Local stand-in for MetaMask: same interface the page implements. */
function localOwner(pk: Hex): OwnerWallet & { signAuthorization: any } {
  const acct = privateKeyToAccount(pk);
  const wc = createWalletClient({ account: acct, chain: net.chain, transport: http(RPC) });
  return {
    address: acct.address,
    sendTransaction: (tx) => wc.sendTransaction({ account: acct, chain: net.chain, to: tx.to, data: tx.data, value: tx.value ?? 0n }),
    async signTypedDataJson(json: string) {
      const doc = JSON.parse(json);
      const { EIP712Domain: _, ...types } = doc.types;
      const toTyped = (typeName: string, value: any): any => {
        const fields = types[typeName];
        if (!fields) return value;
        const o: any = {};
        for (const fld of fields) {
          const v = value[fld.name];
          if (fld.type.endsWith("[]")) o[fld.name] = v.map((x: any) => toTyped(fld.type.slice(0, -2), x));
          else if (/^u?int/.test(fld.type)) o[fld.name] = BigInt(v);
          else o[fld.name] = types[fld.type] ? toTyped(fld.type, v) : v;
        }
        return o;
      };
      return acct.signTypedData({ domain: { ...doc.domain, chainId: Number(doc.domain.chainId) }, types, primaryType: doc.primaryType, message: toTyped(doc.primaryType, doc.message) });
    },
    signAuthorization: acct.signAuthorization,
  };
}

async function simulateAsAgent(agent: Address, ctx: Hex, target: Address, value: bigint, data: Hex) {
  try {
    await f.client.call({ account: agent, to: FRAMEWORK.delegationManager, data: redeemCalldata(ctx, target, value, data) });
    return "ok";
  } catch (e: any) {
    return String(e?.shortMessage ?? e?.message ?? e);
  }
}

console.log(`B2 e2e on ${CHAIN} via ${RPC}`);

const prov = run(env, "provision-agent");
const agent = prov.agent as Address;
await f.fund(agent, LIVE ? "0.3" : "1");
const ownerPk = generatePrivateKey();
const owner = localOwner(ownerPk);
await f.fund(owner.address, LIVE ? "6" : "40");
const createFor = await supportsCreateFor(client, net);
console.log(`  owner ${owner.address}\n  agent ${agent}\n  createFor supported: ${createFor}`);

// start the setup server -------------------------------------------------------------------------
const server = spawn(process.execPath, [join(ROOT, "run.mjs"), "setup-server", "--chain", CHAIN, "--no-open", "--port", "0"], { env });
const serverExit = new Promise<string>((resolve) => {
  const lines: string[] = [];
  createInterface({ input: server.stdout }).on("line", (l) => lines.push(l));
  server.on("exit", () => resolve(lines[lines.length - 1] ?? ""));
});
const first: any = await new Promise((resolve, reject) => {
  const rl = createInterface({ input: server.stdout });
  rl.once("line", (l) => resolve(JSON.parse(l)));
  server.once("exit", () => reject(new Error("setup-server exited early")));
  setTimeout(() => reject(new Error("setup-server did not start")), 60_000);
});
check("setup-server listens on 127.0.0.1 with a token", first.status === "listening" && /^http:\/\/127\.0\.0\.1:\d+\/#t=[0-9a-f]{48}$/.test(first.url), first);
const base = first.url.split("/#")[0];
const token = first.url.split("#t=")[1];
const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-setup-token": token, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  });
  return { status: r.status, json: (await r.json()) as any };
};

const noToken = await fetch(base + "/api/config");
check("API refuses requests without the token", noToken.status === 403);
const badOrigin = await api("/api/done", {}, { origin: "http://evil.example" });
check("API refuses cross-origin POSTs", badOrigin.status === 403, badOrigin);
const page = await fetch(base + "/");
check("page is served with a strict CSP", (page.headers.get("content-security-policy") ?? "").includes("script-src 'self'"));
const appJs = await (await fetch(base + "/app.js")).text();
check("page bundle is served", appJs.length > 1000);
check("page source never assigns innerHTML / inserts HTML", !/\.innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML|document\.write/.test(readFileSync(join(ROOT, "web", "app.ts"), "utf8")));

const cfg = (await api("/api/config")).json;
check("config gives the agent + createFor from the server", getAddress(cfg.agent) === agent && cfg.createFor === createFor, cfg);

// page steps 2–4 -----------------------------------------------------------------------------------
const dep = await deploySmartAccount(client, owner);
const sa = dep.address;
check("smart account deployed (Hybrid)", (await accountKind(client, sa)) === "hybrid", { sa, tx: dep.tx });
await approveSmartAccount(client, owner, net.multiVault, sa, createFor);
const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
const expiresAt = chainNow + 30 * 86400;
for (const [scope, cap] of [["positions", "5"], ["create", "1"]] as const) {
  const delegation = await signScope(owner, { scope, agent, smartAccount: sa, multiVault: net.multiVault, chainId: net.chainId, capWei: parseEther(cap), expiresAt, createFor, now: chainNow });
  const r = await api("/api/delegation", { scope, account: owner.address, smartAccount: sa, delegation, capWei: parseEther(cap), expiresAt });
  check(`server verified and stored the ${scope} delegation`, r.status === 200 && r.json.saved === scope, r.json);
}
// tampering: page claims cap 5 but signed a delegation without the receiver pin
const tampered = await signScope(owner, { scope: "positions", agent, smartAccount: sa, multiVault: net.multiVault, chainId: net.chainId, capWei: parseEther("5"), expiresAt, createFor, now: chainNow });
tampered.caveats = tampered.caveats.filter((c) => c.enforcer !== FRAMEWORK.enforcers.allowedCalldata);
const tr = await api("/api/delegation", { scope: "positions", account: owner.address, smartAccount: sa, delegation: tampered, capWei: parseEther("5"), expiresAt });
check("server refuses a delegation whose caveats don't match the scope", tr.status === 400 && /caveats/.test(tr.json.error), tr.json);

// fund the smart account (manual path) --------------------------------------------------------------
await client.waitForTransactionReceipt({ hash: await owner.sendTransaction({ to: sa, value: parseEther(LIVE ? "2" : "10") }) });

// agent actions ------------------------------------------------------------------------------------
const label = `intuition-skill-b2-e2e-${Date.now()}`;
const atom = run(env, "create-atoms", "--account", owner.address, "--atom", label);
check(`create-atoms succeeds (creator = ${createFor ? "owner EOA" : "smart account"})`, atom.status === "success" && atom.creator === (createFor ? owner.address : sa) && atom.created === true, atom);
if (!createFor) {
  const extra = run(env, "create-atoms", "--account", owner.address, "--atom", label + "-extra", "--deposit", "0.1", "--dry-run");
  check("B2 without createFor refuses an extra deposit at creation (it would credit the smart account)", extra.status === "error" && extra.code === "deposit_would_go_to_smart_account", extra);
}
const termId = atom.termIds?.[0] as Hex;
const d1 = run(env, "deposit", "--account", owner.address, "--term", termId, "--assets", "1");
check("deposit from the smart account succeeds", d1.status === "success", d1);
const ownerShares = await client.readContract({ address: net.multiVault, abi: multiVaultAbi, functionName: "maxRedeem", args: [owner.address, termId, 1n] });
const saShares = await client.readContract({ address: net.multiVault, abi: multiVaultAbi, functionName: "maxRedeem", args: [sa, termId, 1n] });
check("shares are credited to the owner EOA, not the smart account", ownerShares > 0n && saShares === 0n, { ownerShares, saShares });
const balBefore = await client.getBalance({ address: owner.address });
const w1 = run(env, "withdraw", "--account", owner.address, "--term", termId, "--all");
const balAfter = await client.getBalance({ address: owner.address });
check("withdraw sends TRUST to the owner EOA", w1.status === "success" && balAfter > balBefore, { w1, balBefore, balAfter });

// drain attempts -------------------------------------------------------------------------------------
const ctxOf = (scope: string) => JSON.parse(readFileSync(join(env.INTUITION_HOME, "delegations", String(net.chainId), owner.address.toLowerCase(), `${scope}.json`), "utf8")).permissionContext as Hex;
const mk = (fn: string, args: unknown[]) => encodeFunctionData({ abi: multiVaultAbi, functionName: fn as any, args: args as any });
const posCtx = ctxOf("positions");
const createCtx = ctxOf("create");
check("deposit for the agent is rejected", /AllowedCalldataEnforcer/.test(await simulateAsAgent(agent, posCtx, net.multiVault, parseEther("1"), mk("deposit", [agent, termId, 1n, 0n]))));
check("deposit for the smart account itself is rejected", /AllowedCalldataEnforcer/.test(await simulateAsAgent(agent, posCtx, net.multiVault, parseEther("1"), mk("deposit", [sa, termId, 1n, 0n]))));
check("plain transfer out of the smart account is rejected", /AllowedTargetsEnforcer|AllowedMethodsEnforcer/.test(await simulateAsAgent(agent, posCtx, agent, parseEther("1"), "0x")));
if (createFor) {
  check("createAtomsFor with creator = agent is rejected", /AllowedCalldataEnforcer/.test(await simulateAsAgent(agent, createCtx, net.multiVault, parseEther("0.5"), mk("createAtomsFor", [agent, [stringToHex(label + "-x")], [parseEther("0.5")]]))));
  check("plain createAtoms (creator = smart account) is rejected", /AllowedMethodsEnforcer/.test(await simulateAsAgent(agent, createCtx, net.multiVault, parseEther("0.5"), mk("createAtoms", [[stringToHex(label + "-y")], [parseEther("0.5")]]))));
}

// 7715-equivalent budget ----------------------------------------------------------------------------
{
  // MetaMask upgrades the EOA to its 7702 stateless DeleGator when granting; reproduce that here.
  const wc = createWalletClient({ account: privateKeyToAccount(ownerPk), chain: net.chain, transport: http(RPC) });
  const auth = await wc.signAuthorization({ contractAddress: FRAMEWORK.eip7702StatelessDeleGatorImpl, executor: "self" });
  await wc.sendTransaction({ authorizationList: [auth], to: owner.address, data: "0x" } as any);
  const now = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const grant = async (payeeList: Address[], amount: string) => {
    const d: Delegation = {
      delegate: agent,
      delegator: owner.address,
      authority: FRAMEWORK.rootAuthority,
      caveats: [caveat.allowedTargets(payeeList), caveat.exactCalldata("0x"), caveat.periodicNative(parseEther(amount), 7 * 86400, now), caveat.expiresAt(now + 90 * 86400)],
      salt: randomSalt(),
      signature: "0x",
    };
    d.signature = await owner.signTypedDataJson(delegationTypedDataJson(d, net.chainId));
    return {
      chainId: `0x${net.chainId.toString(16)}`,
      to: agent,
      permission: { type: "native-token-periodic", isAdjustmentAllowed: false, data: { periodAmount: parseEther(amount).toString(), periodDuration: 7 * 86400, startTime: now } },
      rules: [{ type: "payee", data: { addresses: payeeList } }, { type: "expiry", data: { timestamp: now + 90 * 86400 } }],
      context: permissionContext([d]),
      dependencies: [],
      delegationManager: FRAMEWORK.delegationManager,
    };
  };
  const b1 = await api("/api/budget", { account: owner.address, purpose: "smart-account", response: await grant([sa], "2") });
  check("server stores the smart-account budget (payee locked to the smart account)", b1.status === 200 && b1.json.saved === "budget-7715-smart-account", b1.json);
  const b2 = await api("/api/budget", { account: owner.address, purpose: "gas", response: await grant([agent], "0.5") });
  check("server stores the gas budget (payee locked to the agent)", b2.status === 200 && b2.json.saved === "budget-7715-gas", b2.json);
  const wide = await api("/api/budget", { account: owner.address, purpose: "smart-account", response: await grant([sa, agent], "2") });
  check("server refuses a budget that can pay more than one address", wide.status === 400 && /restricted/.test(wide.json.error), wide.json);
  const wrongPayee = await api("/api/budget", { account: owner.address, purpose: "gas", response: await grant([sa], "2") });
  check("server refuses a gas budget that pays someone else", wrongPayee.status === 400, wrongPayee.json);
  const notAgent = await api("/api/budget", { account: owner.address, purpose: "gas", response: { ...(await grant([agent], "1")), to: owner.address } });
  check("server refuses a budget not granted to the agent", notAgent.status === 400, notAgent.json);
  const badDep = await api("/api/budget", { account: owner.address, purpose: "gas", response: { ...(await grant([agent], "1")), dependencies: [{ factory: agent, factoryData: "0x1234" }] } });
  check("server refuses unknown deployment dependencies", badDep.status === 400 && /dependency/.test(badDep.json.error), badDep.json);
}
const saBefore = await client.getBalance({ address: sa });
const fund1 = run(env, "fund", "--account", owner.address, "--to", "smart-account", "--amount", "1");
check("fund --to smart-account pulls from the 7715 budget", fund1.status === "success" && (await client.getBalance({ address: sa })) === saBefore + parseEther("1"), fund1);
const fundOver = run(env, "fund", "--account", owner.address, "--to", "smart-account", "--amount", "1.5", "--dry-run");
check("budget refuses more than the period allowance", fundOver.status === "error" && /transfer-amount-exceeded/.test(fundOver.reason ?? ""), fundOver);
if (!LIVE) {
  // auto gas refill: drain the agent below the threshold, then act (fork only: needs setBalance)
  await f.client.request({ method: "anvil_setBalance" as any, params: [agent, "0x" + parseEther("0.01").toString(16)] as any });
  const d2 = run(env, "deposit", "--account", owner.address, "--term", termId, "--assets", "0.5");
  const agentBal = await client.getBalance({ address: agent });
  check("agent refilled its gas from the budget before acting", d2.status === "success" && agentBal > parseEther("0.1"), { d2, agentBal });
} else {
  const g = run(env, "fund", "--account", owner.address, "--to", "agent", "--amount", "0.05");
  check("fund --to agent pulls gas money from the 7715 budget", g.status === "success", g);
}

// revoke / exit (owner-signed UserOps, submitted by the owner) ---------------------------------------
const posRec = JSON.parse(readFileSync(join(env.INTUITION_HOME, "delegations", String(net.chainId), owner.address.toLowerCase(), "positions.json"), "utf8"));
await revokeDelegation(client, owner, sa, posRec.delegation, net.chainId);
const afterRevoke = run(env, "deposit", "--account", owner.address, "--term", termId, "--assets", "0.1", "--dry-run");
check("revoked (via UserOp) delegation is refused", afterRevoke.status === "error" && afterRevoke.code === "authority_revoked", afterRevoke);
const st = run(env, "status");
check("status shows positions revoked, create active, both budgets present", st.accounts?.[0]?.delegations?.positions?.state === "revoked" && st.accounts?.[0]?.delegations?.create?.state === "active" && Object.keys(st.accounts?.[0]?.budgets7715 ?? {}).length === 2, st.accounts?.[0]);
await removeApproval(client, owner, net.multiVault, sa);
if (createFor) {
  const c2 = run(env, "create-atoms", "--account", owner.address, "--atom", label + "-after", "--dry-run");
  check("after removing the MultiVault approval, creation for the owner fails", c2.status === "error" && /CreatorNotApproved/.test(c2.reason ?? ""), c2);
}
const saBal = await client.getBalance({ address: sa });
await withdrawFromSmartAccount(client, owner, sa, null, net.chainId);
const saLeft = await client.getBalance({ address: sa });
check("owner withdraws all of the smart account's TRUST (fee paid from the EntryPoint deposit)", saBal > 0n && saLeft === 0n, { saBal, saLeft });
let failedOpCaught = false;
try {
  await withdrawFromSmartAccount(client, owner, sa, 1n, net.chainId); // nothing left: inner call must fail
} catch (e: any) {
  failedOpCaught = /holds no TRUST|only holds/.test(String(e?.message));
}
check("withdrawing more than the balance is refused before signing", failedOpCaught);

const rv = run(env, "revoke", "--account", owner.address);
check("revoke CLI points B2 users to the page", rv.status === "action_required" && rv.path === "b2", rv);

await api("/api/done", {});
const last = JSON.parse(await serverExit);
check("setup-server exits with the list of saved files", last.status === "ok" && last.saved?.length === 4, last);

// live: return leftovers to the funder
{
  const acct = owsToViemAccount("e2e-agent", { chain: net.caip2, vaultPath: env.OWS_VAULT_PATH });
  const w = createWalletClient({ account: acct, chain: net.chain, transport: http(RPC) });
  await f.sweep({ address: acct.address, send: (to, value) => w.sendTransaction({ account: acct, chain: net.chain, to, value }) });
  await f.sweep({ address: owner.address, send: (to, value) => owner.sendTransaction({ to, value }) });
}

done();
