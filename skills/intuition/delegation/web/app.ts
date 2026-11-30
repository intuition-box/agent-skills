/**
 * B2 setup page. Bundled by setup-server with esbuild; served from 127.0.0.1 only.
 * All dynamic text is set with textContent — never innerHTML. All addresses come from the server.
 */
import { createPublicClient, createWalletClient, custom, formatEther, getAddress, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { erc7715ProviderActions } from "@metamask/smart-accounts-kit/actions";
import {
  approveSmartAccount,
  deploySmartAccount,
  removeApproval,
  revokeDelegation,
  signScope,
  smartAccountOf,
  withdrawFromSmartAccount,
  type OwnerWallet,
} from "../src/core/b2flow.js";
import type { DelegationRecord } from "../src/core/store.js";
import { buildScope } from "../src/core/scopes.js";

type Config = {
  chain: { name: string; chainId: number; rpc: string; explorer: string; symbol: string; label: string };
  multiVault: Address;
  agent: Address;
  createFor: boolean;
  defaults: { expiryDays: number };
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
// The one-time token arrives in the URL fragment (never sent to the server in URLs). Keep it for this tab
// only, so a reload still works, and remove it from the visible URL / history.
const token = (() => {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("t");
  try {
    if (fromHash) sessionStorage.setItem("setup-token", fromHash);
    return fromHash ?? sessionStorage.getItem("setup-token") ?? "";
  } catch {
    return fromHash ?? "";
  }
})();
history.replaceState(null, "", location.pathname);

function status(id: string, msg: string, kind: "" | "ok" | "warn" | "error" = "") {
  const el = $(id);
  el.textContent = msg;
  el.className = `status ${kind}`;
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-setup-token": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j as T;
}

const errText = (e: any) => e?.shortMessage ?? e?.details ?? e?.message ?? String(e);

/** Decimal TRUST from an input; null when empty. */
function trust(id: string): bigint | null {
  const v = $<HTMLInputElement>(id).value.trim();
  if (!v) return null;
  if (!/^\d+(\.\d{1,18})?$/.test(v)) throw new Error(`"${v}" is not a TRUST amount`);
  const wei = parseEther(v);
  if (wei <= 0n) throw new Error("amount must be greater than 0");
  return wei;
}

function days(id: string): number {
  const n = Number($<HTMLInputElement>(id).value.trim());
  if (!Number.isInteger(n) || n <= 0 || n > 3650) throw new Error("enter a whole number of days (1–3650)");
  return n;
}

let cfg: Config;
let client: PublicClient;
let wallet: OwnerWallet;
let account: Address;
let smart: Address;

const eth = (window as any).ethereum;

function lock(ids: string[], locked: boolean) {
  for (const id of ids) $<HTMLButtonElement>(id).disabled = locked;
}

async function init() {
  cfg = await api<Config>("/api/config");
  $("net").textContent = `${cfg.chain.label} (chain ${cfg.chain.chainId})`;
  $("agent").textContent = cfg.agent;
  $<HTMLInputElement>("expiry").value = String(cfg.defaults.expiryDays);
  $("create-note").textContent = cfg.createFor
    ? "Atoms and triples are registered as created by your account."
    : "On this network, atoms and triples are registered as created by your smart account. That doesn't change who attests: your stake does, and the agent's first deposit after creating goes to your account.";
  $("approve-text").textContent = cfg.createFor
    ? "Your account approves the smart account on the Intuition MultiVault to deposit, withdraw and create on your behalf. Shares, withdrawn TRUST and created atoms are credited to your account."
    : "Your account approves the smart account on the Intuition MultiVault to deposit and withdraw on your behalf. Shares and withdrawn TRUST are credited to your account.";
  if (!eth) {
    const f = $("fatal");
    f.hidden = false;
    f.textContent = "MetaMask was not found in this browser. Open this page in the browser where MetaMask is installed.";
    lock(["connect"], true);
  }
}

async function connect() {
  const [addr] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  account = getAddress(addr!);
  const chainHex = toHex(cfg.chain.chainId);
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainHex }] });
  } catch (e: any) {
    if (e?.code !== 4902) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: chainHex,
          chainName: cfg.chain.label,
          nativeCurrency: { name: cfg.chain.symbol, symbol: cfg.chain.symbol, decimals: 18 },
          rpcUrls: [cfg.chain.rpc],
          blockExplorerUrls: [cfg.chain.explorer],
        },
      ],
    });
  }
  const chain = { id: cfg.chain.chainId, name: cfg.chain.label, nativeCurrency: { name: cfg.chain.symbol, symbol: cfg.chain.symbol, decimals: 18 }, rpcUrls: { default: { http: [cfg.chain.rpc] } } } as const;
  client = createPublicClient({ chain, transport: custom(eth) }) as PublicClient;
  const wc = createWalletClient({ account, chain, transport: custom(eth) });
  wallet = {
    address: account,
    sendTransaction: (tx) => wc.sendTransaction({ account, chain, to: tx.to, data: tx.data, value: tx.value ?? 0n }),
    signTypedDataJson: (json) => eth.request({ method: "eth_signTypedData_v4", params: [account, json] }) as Promise<Hex>,
  };
  eth.on?.("accountsChanged", () => location.reload());
  eth.on?.("chainChanged", () => location.reload());

  $("account").textContent = account;
  const sa = await smartAccountOf(client, account);
  smart = sa.address;
  $("smart").textContent = `${smart}${sa.deployed ? "" : " (not created yet)"}`;
  status("s1-status", "Connected.", "ok");
  $("s1").classList.add("done");
  lock(["deploy"], false);
  if (sa.deployed) {
    status("s2-status", "Your smart account already exists.", "ok");
    $("s2").classList.add("done");
    unlockAfterDeploy();
  }
}

function unlockAfterDeploy() {
  lock(["approve", "sign", "budget", "send-smart", "send-agent", "revoke-approval", "withdraw", "refresh"], false);
  void refreshRecords();
}

async function deploy() {
  status("s2-status", "Confirm in MetaMask…");
  const r = await deploySmartAccount(client, wallet);
  $("smart").textContent = r.address;
  status("s2-status", r.tx ? `Created. Transaction ${r.tx}` : "Already created.", "ok");
  $("s2").classList.add("done");
  unlockAfterDeploy();
}

async function approve() {
  status("s3-status", "Confirm in MetaMask…");
  const tx = await approveSmartAccount(client, wallet, cfg.multiVault, smart, cfg.createFor);
  status("s3-status", `Approved. Transaction ${tx}`, "ok");
  $("s3").classList.add("done");
}

async function signAll() {
  const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const expiresAt = $<HTMLInputElement>("noexpiry").checked ? null : chainNow + days("expiry") * 86_400;
  const plan: { scope: "positions" | "create"; capWei: bigint | null }[] = [];
  for (const scope of ["positions", "create"] as const) {
    if (!$<HTMLInputElement>(`scope-${scope}`).checked) continue;
    const noCap = $<HTMLInputElement>(`nocap-${scope}`).checked;
    const capWei = noCap ? null : trust(`cap-${scope}`);
    if (!noCap && capWei === null) throw new Error(`Enter a maximum for "${scope === "positions" ? "deposit" : "create"}", or tick "No limit".`);
    plan.push({ scope, capWei });
  }
  if (!plan.length) throw new Error("Choose at least one permission.");
  showSummary(plan, expiresAt, chainNow);
  for (const p of plan) {
    status("s4-status", `Sign the "${p.scope}" permission in MetaMask…`);
    const delegation = await signScope(wallet, {
      scope: p.scope,
      agent: cfg.agent,
      smartAccount: smart,
      multiVault: cfg.multiVault,
      chainId: cfg.chain.chainId,
      capWei: p.capWei,
      expiresAt,
      createFor: cfg.createFor,
      now: chainNow,
    });
    await api("/api/delegation", { scope: p.scope, account, smartAccount: smart, delegation, capWei: p.capWei, expiresAt });
  }
  status("s4-status", `Saved: ${plan.map((p) => p.scope).join(", ")}. The agent can use them now.`, "ok");
  $("s4").classList.add("done");
  await refreshRecords();
}

/** Plain-language rendering of exactly what each signature allows (MetaMask shows raw enforcer data). */
function showSummary(plan: { scope: "positions" | "create"; capWei: bigint | null }[], expiresAt: number | null, now: number) {
  const ul = $("sign-summary");
  ul.replaceChildren();
  for (const p of plan) {
    const { summary } = buildScope(p.scope, "b2", { account, multiVault: cfg.multiVault, capWei: p.capWei, expiresAt, createFor: cfg.createFor, now });
    const li = document.createElement("li");
    const lines = [
      `${p.scope === "positions" ? "Deposit / withdraw" : "Create"}: agent ${cfg.agent} may call ${summary.methods.map((m) => m.split("(")[0]).join(", ")} on the MultiVault ${cfg.multiVault}`,
      summary.pinned ? `locked to: ${summary.pinned}` : "creator: your smart account",
      `limit: ${p.capWei === null ? "NONE" : `${formatEther(p.capWei)} ${cfg.chain.symbol} in total`}`,
      `expires: ${expiresAt === null ? "never" : new Date(expiresAt * 1000).toLocaleString()}`,
    ];
    li.textContent = lines.join(" · ");
    ul.append(li);
  }
}

async function grantBudget() {
  const smartAmount = trust("budget-amount");
  const gasAmount = trust("gas-amount");
  if (smartAmount === null && gasAmount === null) throw new Error("Enter at least one amount per period.");
  const period = days("budget-days");
  const ends = days("budget-expiry");
  const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const wc = createWalletClient({ account, transport: custom(eth) }).extend(erc7715ProviderActions());
  const supported = await wc.getSupportedExecutionPermissions().catch(() => null);
  const info = supported?.["native-token-periodic"];
  if (!info || !info.chainIds.includes(cfg.chain.chainId))
    throw new Error("This MetaMask does not offer recurring budgets on this network. Use the one-time transfers below.");
  if (!info.ruleTypes.includes("payee"))
    throw new Error("This MetaMask can't restrict who a budget pays, so the page won't request one. Use the one-time transfers below.");
  const granted: string[] = [];
  for (const [purpose, amount, payee, why] of [
    ["smart-account", smartAmount, smart, "Lets your Intuition agent top up your smart account (it can pay only that account)."],
    ["gas", gasAmount, cfg.agent, "Lets your Intuition agent pay its own network fees (it can pay only the agent)."],
  ] as const) {
    if (amount === null) continue;
    status("budget-status", `Review the ${purpose === "gas" ? "fee" : "smart account"} budget in MetaMask…`);
    const [response] = await wc.requestExecutionPermissions([
      {
        chainId: cfg.chain.chainId,
        to: cfg.agent,
        expiry: chainNow + ends * 86_400,
        payee: [payee],
        ...(info.ruleTypes.includes("redeemer") ? { redeemer: [cfg.agent] } : {}),
        permission: {
          type: "native-token-periodic",
          isAdjustmentAllowed: false,
          data: { periodAmount: amount, periodDuration: period * 86_400, startTime: chainNow, justification: why },
        },
      },
    ]);
    await api("/api/budget", { account, purpose, response });
    granted.push(`${formatEther(amount)} ${cfg.chain.symbol} / ${period} days for ${purpose === "gas" ? "fees" : "the smart account"}`);
  }
  status("budget-status", `Budgets granted: ${granted.join("; ")}. Each can pay only its own address.`, "ok");
}

async function send(to: "smart" | "agent") {
  const amount = trust(to === "smart" ? "fund-smart" : "fund-agent");
  if (amount === null) throw new Error("Enter an amount.");
  status("fund-status", "Confirm in MetaMask…");
  const hash = await wallet.sendTransaction({ to: to === "smart" ? smart : cfg.agent, value: amount });
  const rc = await client.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`transfer reverted: ${hash}`);
  status("fund-status", `Sent ${formatEther(amount)} ${cfg.chain.symbol} to the ${to === "smart" ? "smart account" : "agent"}.`, "ok");
}

async function refreshRecords() {
  if (!account) return;
  const state = await api<{ delegations: (DelegationRecord & { disabled: boolean })[] }>(`/api/state?account=${account}`);
  const ul = $("records");
  ul.replaceChildren();
  for (const r of state.delegations) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    const cap = r.summary.capWei ? `cap ${formatEther(BigInt(r.summary.capWei))} ${cfg.chain.symbol}` : "no cap";
    const exp = r.summary.expiresAt ? `until ${new Date(r.summary.expiresAt * 1000).toLocaleDateString()}` : "no expiry";
    label.textContent = `${r.scope === "positions" ? "Deposit / withdraw" : "Create"} — ${cap}, ${exp}${r.disabled ? " — revoked" : ""}`;
    li.append(label);
    ul.append(li);
    if (r.disabled) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "secondary";
    btn.textContent = "Revoke";
    btn.addEventListener("click", () =>
      guard("s6-status", async () => {
        status("s6-status", "Sign the revocation in MetaMask, then confirm the transaction…");
        const tx = await revokeDelegation(client, wallet, r.delegator, r.delegation, cfg.chain.chainId);
        status("s6-status", `Revoked. Transaction ${tx}`, "ok");
      }),
    );
    li.append(btn);
  }
  if (!state.delegations.length) {
    const li = document.createElement("li");
    li.textContent = "No permissions signed yet.";
    ul.append(li);
  }
}

function guard(statusId: string, fn: () => Promise<void>) {
  return fn().catch((e) => status(statusId, errText(e), "error"));
}

function on(id: string, statusId: string, fn: () => Promise<void>) {
  $(id).addEventListener("click", async () => {
    const b = $<HTMLButtonElement>(id);
    b.disabled = true;
    await guard(statusId, fn);
    b.disabled = false;
  });
}

on("connect", "s1-status", connect);
on("deploy", "s2-status", deploy);
on("approve", "s3-status", approve);
on("sign", "s4-status", signAll);
on("budget", "budget-status", grantBudget);
on("send-smart", "fund-status", () => send("smart"));
on("send-agent", "fund-status", () => send("agent"));
on("refresh", "s6-status", refreshRecords);
on("revoke-approval", "s6-status", async () => {
  status("s6-status", "Confirm in MetaMask…");
  const tx = await removeApproval(client, wallet, cfg.multiVault, smart);
  status("s6-status", `MultiVault approval removed. Transaction ${tx}`, "ok");
});
on("withdraw", "s6-status", async () => {
  status("s6-status", "Sign in MetaMask, then confirm the transaction…");
  const tx = await withdrawFromSmartAccount(client, wallet, smart, null, cfg.chain.chainId);
  status("s6-status", `Withdrawn to your account. Transaction ${tx}`, "ok");
});
on("done", "s6-status", async () => {
  await api("/api/done", {});
  status("s6-status", "Setup closed. You can close this tab.", "ok");
});

init().catch((e) => {
  const f = $("fatal");
  f.hidden = false;
  f.textContent = `Setup could not start: ${errText(e)}`;
});
