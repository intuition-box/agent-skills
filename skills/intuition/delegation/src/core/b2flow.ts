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
  type PackedUserOp,
} from "./hybrid.js";
import { FRAMEWORK } from "./networks.js";
import { buildScope, type ScopeName } from "./scopes.js";
import { encodeFunctionData, parseAbi, parseEventLogs } from "viem";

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
 * The EntryPoint deposit is topped up to the full prefund from the EOA first, so the op never depends on
 * the smart account's own balance (which the agent may spend concurrently). handleOps does not revert
 * when the inner call fails, so success is read from the UserOperationEvent.
 */
export async function runAsSmartAccount(client: PublicClient, w: OwnerWallet, smartAccount: Address, call: Hex, chainId: number, built?: PackedUserOp) {
  const op = built ?? (await buildUserOp(client, smartAccount, call));
  const prefund = maxPrefund(op);
  const deposit = await client.readContract({ address: FRAMEWORK.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [smartAccount] });
  if (deposit < prefund)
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
  const hash = await w.sendTransaction({ to: FRAMEWORK.entryPoint, data: handleOpsCalldata(op, w.address) });
  const rc = await client.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`handleOps reverted: ${hash}`);
  const events = parseEventLogs({ abi: userOpEventAbi, logs: rc.logs, eventName: "UserOperationEvent" });
  const mine = events.find((e) => e.args.sender.toLowerCase() === smartAccount.toLowerCase());
  if (!mine) throw new Error(`no UserOperationEvent for ${smartAccount} in ${hash}`);
  if (!mine.args.success) throw new Error(`the smart account call failed inside ${hash} (fee was charged; nothing else changed)`);
  return hash;
}

const userOpEventAbi = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);

export const revokeDelegation = (client: PublicClient, w: OwnerWallet, smartAccount: Address, d: DelegationJson, chainId: number) =>
  runAsSmartAccount(client, w, smartAccount, disableDelegationCall(d), chainId);

/**
 * Withdraw TRUST from the smart account back to the owner. `amount` null = the whole balance: the fee is
 * paid from the EntryPoint deposit (topped up by the owner), so nothing needs to stay behind.
 */
export async function withdrawFromSmartAccount(client: PublicClient, w: OwnerWallet, smartAccount: Address, amount: bigint | null, chainId: number) {
  const bal = await client.getBalance({ address: smartAccount });
  const value = amount ?? bal;
  if (value <= 0n) throw new Error("the smart account holds no TRUST");
  if (value > bal) throw new Error(`the smart account only holds ${bal} wei`);
  const op = await buildUserOp(client, smartAccount, executeCall(w.address, value));
  return runAsSmartAccount(client, w, smartAccount, op.callData, chainId, op);
}
