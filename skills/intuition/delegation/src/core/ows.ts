/**
 * Open Wallet Standard helpers. Keys stay encrypted in the OWS vault; we only ask OWS to sign.
 *  - The agent's own wallet (default name "intuition-agent") signs and pays gas for redemptions.
 *  - B3 only: the user's key is imported *by the user, in their own terminal* (`ows wallet import`),
 *    used to sign the 7702 authorization + delegations, then deleted (`ows wallet delete`).
 * Env: OWS_VAULT_PATH (custom vault, used by tests), INTUITION_AGENT_PASSPHRASE, OWS_PASSPHRASE.
 */
import * as ows from "@open-wallet-standard/core";
import { owsToViemAccount } from "@open-wallet-standard/adapters/viem";
import { createWalletClient, http, type Address, type Hex, type WalletClient } from "viem";
import { normalizeSignature } from "./delegation.js";
import { rpcUrl, type Network } from "./networks.js";
import { loadAgentConfig } from "./store.js";

export const vaultPath = () => process.env.OWS_VAULT_PATH || undefined;
export const DEFAULT_AGENT_WALLET = "intuition-agent";

export function evmAddress(walletName: string): Address {
  const w = ows.getWallet(walletName, vaultPath());
  const evm = w.accounts.find((a: any) => String(a.chainId).startsWith("eip155:"));
  if (!evm) throw new Error(`OWS wallet "${walletName}" has no EVM account`);
  return evm.address as Address;
}

export function walletExists(name: string): boolean {
  try {
    ows.getWallet(name, vaultPath());
    return true;
  } catch {
    return false;
  }
}

export function createWallet(name: string, passphrase?: string): Address {
  ows.createWallet(name, passphrase, undefined, vaultPath());
  return evmAddress(name);
}

export function agentWalletName(): string {
  return process.env.INTUITION_AGENT_WALLET || loadAgentConfig()?.owsWallet || DEFAULT_AGENT_WALLET;
}

/** viem wallet client for the agent; throws if the vault wallet does not match the configured address. */
export function agentWalletClient(net: Network): { client: WalletClient; address: Address } {
  const name = agentWalletName();
  const account = owsToViemAccount(name, {
    chain: net.caip2,
    passphrase: process.env.INTUITION_AGENT_PASSPHRASE,
    vaultPath: vaultPath(),
  });
  const cfg = loadAgentConfig();
  if (cfg && cfg.owsWallet === name && cfg.address.toLowerCase() !== account.address.toLowerCase())
    throw new Error(`OWS wallet "${name}" is ${account.address}, but agent.json says ${cfg.address}`);
  return {
    client: createWalletClient({ account, chain: net.chain, transport: http(rpcUrl(net)) }),
    address: account.address,
  };
}

/** Viem wallet client for a user wallet imported in OWS (B3 setup/revoke only). */
export function userWalletClient(net: Network, walletName: string) {
  const account = owsToViemAccount(walletName, { chain: net.caip2, passphrase: process.env.OWS_PASSPHRASE, vaultPath: vaultPath() });
  return { client: createWalletClient({ account, chain: net.chain, transport: http(rpcUrl(net)) }), address: account.address };
}

export function signTypedDataJson(walletName: string, net: Network, json: string): Hex {
  const r = ows.signTypedData(walletName, net.caip2, json, process.env.OWS_PASSPHRASE, undefined, vaultPath());
  return normalizeSignature(r.signature, r.recoveryId ?? undefined);
}

/** EIP-7702 authorization for `implementation`, signed by the user's OWS wallet. */
export function signAuthorization(walletName: string, net: Network, implementation: Address, nonce: number) {
  const r = ows.signAuthorization(walletName, net.caip2, implementation, String(nonce), process.env.OWS_PASSPHRASE, undefined, vaultPath());
  return { signature: r.signature, recoveryId: r.recoveryId ?? undefined };
}
