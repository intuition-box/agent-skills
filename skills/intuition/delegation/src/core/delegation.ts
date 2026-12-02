/**
 * ERC-7710 delegation primitives for the MetaMask Delegation Framework v1.3.0.
 * Pure and browser-safe (no Node APIs): shared by the CLI scripts and the B2 setup page.
 */
import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  hashStruct,
  hashTypedData,
  parseAbiParameters,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { delegationManagerAbi } from "./abi.js";
import { FRAMEWORK } from "./networks.js";

export type Caveat = { enforcer: Address; terms: Hex; args: Hex };
export type Delegation = {
  delegate: Address;
  delegator: Address;
  authority: Hex;
  caveats: Caveat[];
  salt: bigint;
  signature: Hex;
};

/** Delegation with the salt as a decimal string — the JSON-safe form stored on disk and sent over HTTP. */
export type DelegationJson = Omit<Delegation, "salt"> & { salt: string };

export const toJson = (d: Delegation): DelegationJson => ({ ...d, salt: d.salt.toString() });
export const fromJson = (d: DelegationJson): Delegation => ({ ...d, salt: BigInt(d.salt) });

// ───────────────────────────── EIP-712 ─────────────────────────────

/** Domain of the DelegationManager. Checked against `getDomainHash()` before any signature. */
export const delegationDomain = (chainId: number) =>
  ({
    name: "DelegationManager",
    version: "1",
    chainId,
    verifyingContract: FRAMEWORK.delegationManager,
  }) as const;

/**
 * The signed Caveat type has only (enforcer, terms): `args` is NOT signed and is set
 * at redemption time. Never rely on `args` for scope.
 */
export const delegationTypes = {
  Delegation: [
    { name: "delegate", type: "address" },
    { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" },
    { name: "caveats", type: "Caveat[]" },
    { name: "salt", type: "uint256" },
  ],
  Caveat: [
    { name: "enforcer", type: "address" },
    { name: "terms", type: "bytes" },
  ],
} as const;

export const delegationMessage = (d: Delegation) => ({
  delegate: d.delegate,
  delegator: d.delegator,
  authority: d.authority,
  caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms })),
  salt: d.salt,
});

/** Struct hash = `DelegationManager.getDelegationHash(d)` = the key of `disabledDelegations`. */
export const delegationHash = (d: Delegation): Hex =>
  hashStruct({ data: delegationMessage(d), primaryType: "Delegation", types: delegationTypes });

/** EIP-712 digest the delegator signs (ECDSA for 7702 EOAs, owner ECDSA verified via ERC-1271 for Hybrid). */
export const delegationDigest = (d: Delegation, chainId: number): Hex =>
  hashTypedData({
    domain: delegationDomain(chainId),
    types: delegationTypes,
    primaryType: "Delegation",
    message: delegationMessage(d),
  });

/** Full EIP-712 JSON (with EIP712Domain) for wallets that take a raw typed-data document (OWS, eth_signTypedData_v4). */
export function delegationTypedDataJson(d: Delegation, chainId: number): string {
  return JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ...delegationTypes,
    },
    primaryType: "Delegation",
    domain: delegationDomain(chainId),
    // OWS needs uint256 values above u128 as hex strings.
    message: { ...delegationMessage(d), salt: toHex(d.salt, { size: 32 }) },
  });
}

export function randomSalt(): bigint {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return BigInt(toHex(bytes));
}

// ───────────────────────────── encoding ─────────────────────────────

const delegationArray = parseAbiParameters(
  "(address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature)[]",
);

/** `_permissionContexts[i]` = abi.encode(Delegation[]), leaf first. */
export const permissionContext = (chain: Delegation[]): Hex => encodeAbiParameters(delegationArray, [chain]);

/** ExecutionLib.encodeSingle = abi.encodePacked(target, value, callData). */
export const encodeExecution = (target: Address, value: bigint, callData: Hex): Hex =>
  encodePacked(["address", "uint256", "bytes"], [target, value, callData]);

/** Single call, revert on failure. Enforcers used here only accept this mode. */
export const MODE_SINGLE_DEFAULT = ("0x" + "00".repeat(32)) as Hex;

export function redeemCalldata(ctx: Hex, target: Address, value: bigint, callData: Hex): Hex {
  return encodeFunctionData({
    abi: delegationManagerAbi,
    functionName: "redeemDelegations",
    args: [[ctx], [MODE_SINGLE_DEFAULT], [encodeExecution(target, value, callData)]],
  });
}

/** 65-byte r‖s‖v → viem authorization fields (OWS returns r‖s plus a recovery id, sometimes r‖s‖v). */
export function splitSignature(sig: Hex, recoveryId?: number) {
  const raw = sig.slice(2);
  const r = ("0x" + raw.slice(0, 64)) as Hex;
  const s = ("0x" + raw.slice(64, 128)) as Hex;
  let v = raw.length >= 130 ? parseInt(raw.slice(128, 130), 16) : (recoveryId ?? 0);
  if (v >= 27) v -= 27;
  return { r, s, yParity: v };
}

/** Normalise a signature to 0x-prefixed 65 bytes (r‖s‖v with v ∈ {27,28}). */
export function normalizeSignature(sig: string, recoveryId?: number): Hex {
  const raw = sig.startsWith("0x") ? sig.slice(2) : sig;
  if (raw.length === 130) {
    const v = parseInt(raw.slice(128), 16);
    return ("0x" + raw.slice(0, 128) + (v < 27 ? (v + 27).toString(16) : raw.slice(128))) as Hex;
  }
  if (raw.length === 128 && recoveryId !== undefined) return ("0x" + raw + (recoveryId + 27).toString(16)) as Hex;
  throw new Error(`unexpected signature length ${raw.length / 2} bytes`);
}

export const concatHex = concat;
