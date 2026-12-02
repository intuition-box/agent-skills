/**
 * B2 helpers: the user's MetaMask EOA owns a Hybrid DeleGator smart account (deployed through
 * SimpleFactory). Browser-safe — used by the setup page and by the headless E2E test.
 *
 * The Hybrid only executes calls through the ERC-4337 EntryPoint (or itself). Intuition has no public
 * bundler, so the owner signs a PackedUserOperation (EIP-712, domain "HybridDeleGator"/"1") in MetaMask
 * and then submits `EntryPoint.handleOps([op], beneficiary)` from their own EOA. No agent involved.
 */
import { Implementation, toMetaMaskSmartAccount, getSmartAccountsEnvironment } from "@metamask/smart-accounts-kit";
import { concat, encodeFunctionData, pad, toHex, type Address, type Hex, type PublicClient } from "viem";
import { deleGatorAbi, entryPointAbi, multiVaultAbi, APPROVAL } from "./abi.js";
import { fromJson, type DelegationJson } from "./delegation.js";
import { FRAMEWORK } from "./networks.js";

/** Counterfactual Hybrid account for `owner` + factory call to deploy it. */
export async function hybridAccount(client: PublicClient, owner: Address, salt: Hex = "0x") {
  if (!client.chain) throw new Error("hybridAccount needs a public client created with a chain");
  const environment = getSmartAccountsEnvironment(client.chain.id);
  const signer = {
    account: {
      address: owner,
      signMessage: async () => {
        throw new Error("not used");
      },
      signTypedData: async () => {
        throw new Error("not used");
      },
    },
  };
  const sa = await toMetaMaskSmartAccount({
    client: client as any,
    implementation: Implementation.Hybrid,
    deployParams: [owner, [], [], []],
    deploySalt: salt,
    signer: signer as any,
    environment,
  });
  const { factory, factoryData } = await sa.getFactoryArgs();
  if (factory && factory.toLowerCase() !== FRAMEWORK.simpleFactory.toLowerCase())
    throw new Error(`kit returned unexpected factory ${factory}`);
  return { address: sa.address as Address, factory: factory as Address | undefined, factoryData: factoryData as Hex | undefined };
}

/** MultiVault approval the EOA grants the smart account: deposit + redeem (+ create where supported). */
export const approvalType = (createFor: boolean) => (createFor ? APPROVAL.ALL : APPROVAL.BOTH);

export const approveCalldata = (smartAccount: Address, createFor: boolean): Hex =>
  encodeFunctionData({ abi: multiVaultAbi, functionName: "approve", args: [smartAccount, approvalType(createFor)] });

export const revokeApprovalCalldata = (smartAccount: Address): Hex =>
  encodeFunctionData({ abi: multiVaultAbi, functionName: "approve", args: [smartAccount, APPROVAL.NONE] });

// ───────────────────────────── UserOperations ─────────────────────────────

export type PackedUserOp = {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
};

const packUints = (hi: bigint, lo: bigint): Hex => concat([pad(toHex(hi), { size: 16 }), pad(toHex(lo), { size: 16 })]);

export const GAS = { verification: 250_000n, call: 400_000n, preVerification: 80_000n };

/** Unsigned op calling the Hybrid itself. `call` is Hybrid calldata (disableDelegation, execute, …). */
export async function buildUserOp(client: PublicClient, sender: Address, call: Hex): Promise<PackedUserOp> {
  const nonce = await client.readContract({ address: FRAMEWORK.entryPoint, abi: entryPointAbi, functionName: "getNonce", args: [sender, 0n] });
  const fees = await client.estimateFeesPerGas().catch(async () => ({ maxFeePerGas: (await client.getGasPrice()) * 2n, maxPriorityFeePerGas: 0n }));
  const maxFee = (fees.maxFeePerGas ?? 0n) * 2n || 1n;
  const tip = fees.maxPriorityFeePerGas ?? 0n;
  return {
    sender,
    nonce,
    initCode: "0x",
    callData: call,
    accountGasLimits: packUints(GAS.verification, GAS.call),
    preVerificationGas: GAS.preVerification,
    gasFees: packUints(tip, maxFee),
    paymasterAndData: "0x",
    signature: "0x",
  };
}

/** Upper bound the account pays the EntryPoint for this op. */
export function maxPrefund(op: PackedUserOp): bigint {
  const maxFee = BigInt("0x" + op.gasFees.slice(2 + 32));
  return (GAS.verification + GAS.call + op.preVerificationGas) * maxFee;
}

/** EIP-712 document the owner signs (DeleGatorCore.getPackedUserOperationTypedDataHash). */
export function userOpTypedData(op: PackedUserOp, chainId: number) {
  return {
    domain: { name: "HybridDeleGator", version: "1", chainId, verifyingContract: op.sender },
    types: {
      PackedUserOperation: [
        { name: "sender", type: "address" },
        { name: "nonce", type: "uint256" },
        { name: "initCode", type: "bytes" },
        { name: "callData", type: "bytes" },
        { name: "accountGasLimits", type: "bytes32" },
        { name: "preVerificationGas", type: "uint256" },
        { name: "gasFees", type: "bytes32" },
        { name: "paymasterAndData", type: "bytes" },
        { name: "entryPoint", type: "address" },
      ],
    },
    primaryType: "PackedUserOperation" as const,
    message: {
      sender: op.sender,
      nonce: op.nonce,
      initCode: op.initCode,
      callData: op.callData,
      accountGasLimits: op.accountGasLimits,
      preVerificationGas: op.preVerificationGas,
      gasFees: op.gasFees,
      paymasterAndData: op.paymasterAndData,
      entryPoint: FRAMEWORK.entryPoint,
    },
  };
}

export const handleOpsCalldata = (op: PackedUserOp, beneficiary: Address): Hex =>
  encodeFunctionData({ abi: entryPointAbi, functionName: "handleOps", args: [[op], beneficiary] });

export const disableDelegationCall = (d: DelegationJson): Hex =>
  encodeFunctionData({ abi: deleGatorAbi, functionName: "disableDelegation", args: [fromJson(d)] });

export const executeCall = (target: Address, value: bigint, data: Hex = "0x"): Hex =>
  encodeFunctionData({ abi: deleGatorAbi, functionName: "execute", args: [{ target, value, callData: data }] });
