/** Readable reasons for reverts surfaced while simulating `redeemDelegations`. */
import { decodeErrorResult, parseAbi, type Hex } from "viem";

const errorsAbi = parseAbi([
  // MultiVault (intuition-contracts-v2)
  "error MultiVault_ActionExceedsMaxAssets()",
  "error MultiVault_ActionExceedsMaxShares()",
  "error MultiVault_ArraysNotSameLength()",
  "error MultiVault_AtomDataTooLong()",
  "error MultiVault_AtomDoesNotExist(bytes32 atomId)",
  "error MultiVault_AtomExists(bytes atomData)",
  "error MultiVault_CannotDirectlyInitializeCounterTriple()",
  "error MultiVault_CreatorNotApproved()",
  "error MultiVault_DepositBelowMinimumDeposit()",
  "error MultiVault_DepositOrRedeemZeroShares()",
  "error MultiVault_DepositTooSmallToCoverMinShares()",
  "error MultiVault_HasCounterStake()",
  "error MultiVault_InsufficientAssets()",
  "error MultiVault_InsufficientBalance()",
  "error MultiVault_InsufficientRemainingSharesInVault(uint256 remainingShares)",
  "error MultiVault_InsufficientSharesInVault()",
  "error MultiVault_InvalidArrayLength()",
  "error MultiVault_NoAtomDataProvided()",
  "error MultiVault_RedeemerNotApproved()",
  "error MultiVault_RedeemYieldsNoAssets()",
  "error MultiVault_SenderNotApproved()",
  "error MultiVault_SlippageExceeded()",
  "error MultiVault_TermDoesNotExist(bytes32 termId)",
  "error MultiVault_TermNotTriple()",
  "error MultiVault_TripleExists(bytes32 tripleId, bytes32 subjectId, bytes32 predicateId, bytes32 objectId)",
  "error MultiVault_UnexpectedValue()",
  "error MultiVault_ZeroAddress()",
  "error MultiVaultCore_AtomDoesNotExist(bytes32 atomId)",
  "error MultiVaultCore_TermDoesNotExist(bytes32 termId)",
  "error MultiVaultCore_TripleDoesNotExist(bytes32 tripleId)",
  // DelegationManager / DeleGator (delegation-framework v1.3.0)
  "error InvalidDelegate()",
  "error InvalidDelegator()",
  "error InvalidAuthority()",
  "error InvalidEOASignature()",
  "error InvalidERC1271Signature()",
  "error CannotUseADisabledDelegation()",
  "error BatchDataLengthMismatch()",
  "error EnforcedPause()",
  "error NotDelegationManager()",
  "error NotEntryPointOrSelf()",
  "error NotEntryPoint()",
  "error FailedInnerCall()",
]);

const HINTS: Record<string, string> = {
  MultiVault_SenderNotApproved: "smart-account setup: your wallet has not approved the smart account to deposit on the MultiVault (setup page, step 3)",
  MultiVault_RedeemerNotApproved: "smart-account setup: your wallet has not approved the smart account to withdraw on the MultiVault (setup page, step 3)",
  MultiVault_CreatorNotApproved: "smart-account setup: your wallet has not approved the smart account to create on the MultiVault (setup page, step 3)",
  MultiVault_SlippageExceeded: "price moved beyond the slippage bound — re-preview and retry, or widen --slippage",
  CannotUseADisabledDelegation: "the user revoked this delegation",
  InvalidDelegate: "the transaction was not sent by the delegate (agent) named in the delegation",
  InvalidERC1271Signature: "the delegator rejected the signature (wrong owner, wrong chain, or smart account changed)",
  InvalidEOASignature: "the signature does not recover to the delegator",
};

export function explainRevert(data: Hex | undefined, fallback: string): string {
  if (!data || data === "0x") return fallback;
  try {
    const r = decodeErrorResult({ abi: errorsAbi, data });
    const hint = HINTS[r.errorName];
    const args = r.args?.length ? `(${r.args.map(String).join(", ")})` : "";
    return `${r.errorName}${args}${hint ? ` — ${hint}` : ""}`;
  } catch {
    return fallback;
  }
}
