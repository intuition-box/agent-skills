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

type Config = {
  chain: { name: string; chainId: number; rpc: string; explorer: string; symbol: string; label: string };
  multiVault: Address;
  agent: Address;
  createFor: boolean;
  defaults: { expiryDays: number };
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const token = new URLSearchParams(location.hash.slice(1)).get("t") ?? "";
history.replaceState(null, "", location.pathname); // keep the token out of the visible URL / history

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

async function grantBudget() {
  const amount = trust("budget-amount");
  if (amount === null) throw new Error("Enter the TRUST per period.");
  const period = days("budget-days");
  const ends = days("budget-expiry");
  const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  const wc = createWalletClient({ account, transport: custom(eth) }).extend(erc7715ProviderActions());
  let rules: string[] = [];
  try {
    const supported = await wc.getSupportedExecutionPermissions();
    const info = supported["native-token-periodic"];
    if (!info || !info.chainIds.includes(cfg.chain.chainId)) throw new Error("This MetaMask does not offer recurring budgets on this network. Use a one-time transfer instead.");
    rules = info.ruleTypes;
  } catch (e) {
    if (String(errText(e)).includes("does not offer")) throw e;
    // Older wallets may not implement the discovery call: try the request directly.
  }
  status("budget-status", "Review the budget in MetaMask…");
  const [granted] = await wc.requestExecutionPermissions([
    {
      chainId: cfg.chain.chainId,
      to: cfg.agent,
      expiry: chainNow + ends * 86_400,
      ...(rules.includes("payee") ? { payee: [smart, cfg.agent] } : {}),
      ...(rules.includes("redeemer") ? { redeemer: [cfg.agent] } : {}),
      permission: {
        type: "native-token-periodic",
        isAdjustmentAllowed: true,
        data: {
          periodAmount: amount,
          periodDuration: period * 86_400,
          startTime: chainNow,
          justification: "Lets your Intuition agent top up your smart account and pay its own network fees.",
        },
      },
    },
  ]);
  await api("/api/budget", { account, response: granted });
  status("budget-status", `Budget granted: up to ${formatEther(amount)} ${cfg.chain.symbol} every ${period} days${rules.includes("payee") ? ", paid only to your smart account or the agent" : ""}.`, "ok");
}

async function send(to: "smart" | "agent") {
  const amount = trust(to === "smart" ? "fund-smart" : "fund-agent");
  if (amount === null) throw new Error("Enter an amount.");
  status("fund-status", "Confirm in MetaMask…");
  const hash = await wallet.sendTransaction({ to: to === "smart" ? smart : cfg.agent, value: amount });
  await client.waitForTransactionReceipt({ hash });
  status("fund-status", `Sent ${formatEther(amount)} ${cfg.chain.symbol} to the ${to === "smart" ? "smart account" : "agent"}.`, "ok");
}

async function refreshRecords() {
  if (!account) return;
  const state = await api<{ delegations: DelegationRecord[]; budget: unknown }>(`/api/state?account=${account}`);
  const ul = $("records");
  ul.replaceChildren();
  for (const r of state.delegations) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    const cap = r.summary.capWei ? `cap ${formatEther(BigInt(r.summary.capWei))} ${cfg.chain.symbol}` : "no cap";
    const exp = r.summary.expiresAt ? `until ${new Date(r.summary.expiresAt * 1000).toLocaleDateString()}` : "no expiry";
    label.textContent = `${r.scope === "positions" ? "Deposit / withdraw" : "Create"} — ${cap}, ${exp}`;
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
    li.append(label, btn);
    ul.append(li);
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
