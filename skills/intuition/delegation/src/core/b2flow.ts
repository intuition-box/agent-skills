/**
 * B2 setup steps, independent of the wallet. The page passes a MetaMask-backed `OwnerWallet`;
 * the headless E2E test passes a local key. Browser-safe.
 */
import { type Address, type Hex, type PublicClient } from "viem";
import { entryPointAbi } from "./abi.js";
import { delegationTypedDataJson, randomSalt, toJson, type Delegation, type DelegationJson } from "./delegation.js";
import {
  approveCalldata,
  buildUserOp,
  disableDelegationCall,
  executeCall,
  handleOpsCalldata,
  hybridAccount,
  maxPrefund,
  revokeApprovalCalldata,
  userOpTypedData,
} from "./hybrid.js";
import { FRAMEWORK } from "./networks.js";
import { buildScope, type ScopeName } from "./scopes.js";
import { encodeFunctionData } from "viem";

export interface OwnerWallet {
  address: Address;
  sendTransaction(tx: { to: Address; data?: Hex; value?: bigint }): Promise<Hex>;
  /** Full EIP-712 JSON (eth_signTypedData_v4 document). Returns a 65-byte signature. */
  signTypedDataJson(json: string): Promise<Hex>;
}

const bigintJson = (o: unknown) => JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v));

async function sendAndWait(client: PublicClient, w: OwnerWallet, tx: { to: Address; data?: Hex; value?: bigint }) {
  const hash = await w.sendTransaction(tx);
  const rc = await client.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`transaction reverted: ${hash}`);
  return hash;
}

export async function smartAccountOf(client: PublicClient, owner: Address) {
  const sa = await hybridAccount(client, owner);
  const code = await client.getCode({ address: sa.address });
  return { ...sa, deployed: Boolean(code && code !== "0x") };
}

export async function deploySmartAccount(client: PublicClient, w: OwnerWallet) {
  const sa = await smartAccountOf(client, w.address);
  if (sa.deployed) return { address: sa.address, tx: null as Hex | null };
  if (!sa.factory || !sa.factoryData) throw new Error("no factory data for the smart account");
  const tx = await sendAndWait(client, w, { to: sa.factory, data: sa.factoryData });
  return { address: sa.address, tx };
}

export const approveSmartAccount = (client: PublicClient, w: OwnerWallet, multiVault: Address, smartAccount: Address, createFor: boolean) =>
  sendAndWait(client, w, { to: multiVault, data: approveCalldata(smartAccount, createFor) });

export const removeApproval = (client: PublicClient, w: OwnerWallet, multiVault: Address, smartAccount: Address) =>
  sendAndWait(client, w, { to: multiVault, data: revokeApprovalCalldata(smartAccount) });

export type SignScopeParams = {
  scope: ScopeName;
  agent: Address;
  smartAccount: Address;
  multiVault: Address;
  chainId: number;
  capWei: bigint | null;
  expiresAt: number | null;
  createFor: boolean;
  now: number;
};

/** Owner signs, for the smart account, a delegation to the agent. Returns the JSON the server verifies and stores. */
export async function signScope(w: OwnerWallet, p: SignScopeParams): Promise<DelegationJson> {
  const { caveats } = buildScope(p.scope, "b2", {
    account: w.address,
    multiVault: p.multiVault,
    capWei: p.capWei,
    expiresAt: p.expiresAt,
    createFor: p.createFor,
    now: p.now,
  });
  const d: Delegation = { delegate: p.agent, delegator: p.smartAccount, authority: FRAMEWORK.rootAuthority, caveats, salt: randomSalt(), signature: "0x" };
  d.signature = await w.signTypedDataJson(delegationTypedDataJson(d, p.chainId));
  return toJson(d);
}

/**
 * Run a call *as the smart account*: owner signs a UserOp, owner's EOA submits handleOps.
 * Tops up the account's EntryPoint deposit first if its balance can't cover the prefund.
 */
export async function runAsSmartAccount(client: PublicClient, w: OwnerWallet, smartAccount: Address, call: Hex, chainId: number) {
  const op = await buildUserOp(client, smartAccount, call);
  const prefund = maxPrefund(op);
  const [bal, deposit] = await Promise.all([
    client.getBalance({ address: smartAccount }),
    client.readContract({ address: FRAMEWORK.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [smartAccount] }),
  ]);
  if (bal + deposit < prefund)
    await sendAndWait(client, w, {
      to: FRAMEWORK.entryPoint,
      data: encodeFunctionData({ abi: entryPointAbi, functionName: "depositTo", args: [smartAccount] }),
      value: prefund - deposit,
    });
  const typed = userOpTypedData(op, chainId);
  op.signature = await w.signTypedDataJson(
    bigintJson({
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        ...typed.types,
      },
      primaryType: typed.primaryType,
      domain: typed.domain,
      message: typed.message,
    }),
  );
  return sendAndWait(client, w, { to: FRAMEWORK.entryPoint, data: handleOpsCalldata(op, w.address) });
}

export const revokeDelegation = (client: PublicClient, w: OwnerWallet, smartAccount: Address, d: DelegationJson, chainId: number) =>
  runAsSmartAccount(client, w, smartAccount, disableDelegationCall(d), chainId);

/** Withdraw TRUST from the smart account back to the owner. `amount` null = everything minus the fee reserve. */
export async function withdrawFromSmartAccount(client: PublicClient, w: OwnerWallet, smartAccount: Address, amount: bigint | null, chainId: number) {
  const bal = await client.getBalance({ address: smartAccount });
  const reserve = maxPrefund(await buildUserOp(client, smartAccount, executeCall(w.address, 0n)));
  const value = amount ?? bal - reserve;
  if (value <= 0n) throw new Error("nothing to withdraw after keeping the fee reserve");
  if (value + reserve > bal) throw new Error("amount too large: keep some TRUST in the smart account for this transaction's fee");
  return runAsSmartAccount(client, w, smartAccount, executeCall(w.address, value), chainId);
}
