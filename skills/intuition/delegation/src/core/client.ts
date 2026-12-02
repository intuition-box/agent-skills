import { createPublicClient, hashDomain, http, type Address, type Hex, type PublicClient } from "viem";
import { delegationManagerAbi, multiVaultAbi } from "./abi.js";
import { delegationDomain } from "./delegation.js";
import { FRAMEWORK, rpcUrl, type Network } from "./networks.js";

export function publicClient(net: Network): PublicClient {
  return createPublicClient({ chain: net.chain, transport: http(rpcUrl(net), { timeout: 30_000 }) }) as PublicClient;
}

/** Refuse to sign anything if the local EIP-712 domain does not match the deployed DelegationManager. */
export async function assertDomain(client: PublicClient, net: Network) {
  const onChain = await client.readContract({
    address: FRAMEWORK.delegationManager,
    abi: delegationManagerAbi,
    functionName: "getDomainHash",
  });
  const d = delegationDomain(net.chainId);
  const local = hashDomain({
    domain: { ...d, chainId: BigInt(d.chainId) },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
    },
  });
  if (onChain.toLowerCase() !== local.toLowerCase())
    throw new Error(`EIP-712 domain mismatch on ${net.name}: chain ${onChain} vs local ${local} — wrong chain or framework version`);
}

export type AccountKind = "eoa" | "7702-delegator" | "7702-other" | "hybrid" | "contract";

const DESIGNATOR = ("0xef0100" + FRAMEWORK.eip7702StatelessDeleGatorImpl.slice(2)).toLowerCase();

export async function accountKind(client: PublicClient, addr: Address): Promise<AccountKind> {
  const code = ((await client.getCode({ address: addr })) ?? "0x").toLowerCase();
  if (code === "0x") return "eoa";
  if (code === DESIGNATOR) return "7702-delegator";
  if (code.startsWith("0xef0100")) return "7702-other";
  // Hybrid accounts are ERC-1967 proxies created by SimpleFactory; detect by implementation slot.
  const impl = await client.getStorageAt({
    address: addr,
    slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  });
  if (impl && impl.toLowerCase().endsWith(FRAMEWORK.hybridDeleGatorImpl.slice(2).toLowerCase())) return "hybrid";
  return "contract";
}

/**
 * Feature probe: does this MultiVault have `createAtomsFor` + the CREATION approval bit?
 * True on mainnet, false on testnet as of November 2026 — always probe.
 * Missing function → empty revert; present → `MultiVault_CreatorNotApproved()` (0x508e81aa).
 */
export async function supportsCreateFor(client: PublicClient, net: Network): Promise<boolean> {
  try {
    await client.simulateContract({
      address: net.multiVault,
      abi: multiVaultAbi,
      functionName: "createAtomsFor",
      args: ["0x000000000000000000000000000000000000dEaD", [], []],
      account: "0x000000000000000000000000000000000000bEEF",
    });
    return true;
  } catch (e: any) {
    const data = findRevertData(e);
    if (data?.toLowerCase().startsWith("0x508e81aa")) return true; // MultiVault_CreatorNotApproved: function exists
    if (data === "0x" || /execution reverted/i.test(String(e?.shortMessage ?? e?.message ?? ""))) return false; // no such function
    throw new Error(`could not probe createAtomsFor on ${net.name}: ${errorMessage(e)}`); // network error: don't guess
  }
}

/** Dig the raw revert data out of a viem error chain. */
export function findRevertData(e: any): Hex | undefined {
  for (let cur = e; cur; cur = cur.cause) {
    if (typeof cur.data === "string" && cur.data.startsWith("0x")) return cur.data as Hex;
    if (cur.data && typeof cur.data.data === "string") return cur.data.data as Hex;
    if (typeof cur.raw === "string" && cur.raw.startsWith("0x")) return cur.raw as Hex;
  }
  return undefined;
}

export function errorMessage(e: any): string {
  return e?.shortMessage ?? e?.details ?? e?.message ?? String(e);
}
