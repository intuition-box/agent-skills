# Delegated Authority Gate

Checks the agent runs before every redemption of a delegation it stores per scope (`positions`,
`create`, `gas`). `delegation/src/core/verify.ts` (`authorityGate`) implements them and `deposit`,
`withdraw`, `create-*` and `refill-gas` call it; `fund` and the automatic gas refill, which redeem a 7715
budget or the gas delegation, rely on simulation (check 9) and the on-chain caveats; this file states the contract so agents and
reviewers can reason about it, and so hosts that redeem with their own code apply the same gate.

| # | Check | Fails with |
|---|---|---|
| 1 | The record's `chainId` is the session chain, and its DelegationManager is `0xdb9B…7dB3` | `authority_wrong_chain`, `authority_wrong_manager` |
| 2 | `delegate` is this agent's address (the OWS wallet in `~/.intuition/agent.json`), and the record's delegator matches the signed one (B3: the account itself) | `authority_wrong_delegate`, `authority_tampered` |
| 3 | The EIP-712 struct hash recomputed from the stored delegation equals the stored `delegationHash` | `authority_tampered` |
| 4 | The stored `permissionContext` is exactly `abi.encode([delegation])` | `authority_tampered` |
| 5 | `authority` is ROOT (`0xff…ff`); chained delegations are not used | `authority_unsupported_chain` |
| 6 | `disabledDelegations(hash)` is false and the DelegationManager is not `paused()` | `authority_revoked`, `authority_paused` |
| 7 | If a TimestampEnforcer caveat exists: `block.timestamp + 60s < validBefore` (chain time, not the local clock) | `authority_expired` |
| 8 | The delegator is the expected kind: B3 → EOA with the 7702 designator to EIP7702StatelessDeleGator; B2 → deployed Hybrid DeleGator | `authority_not_executable` |
| 9 | The exact `redeemDelegations` call simulates successfully from the agent | `simulation_failed` + decoded reason |

Check 9 proves caveat compliance (targets, methods, receiver/creator pin, caps, periods) and executability
against current chain state; enforcer reverts are surfaced as readable reasons.

## At signing time

Before any delegation is stored (B3 `sign-eoa`, B2 setup server):

- the local EIP-712 domain hash equals `DelegationManager.getDomainHash()` (wrong chain or framework
  version → refuse to sign);
- `getDelegationHash(delegation)` on-chain equals the local struct hash;
- `delegator.isValidSignature(digest, signature)` returns `0x1626ba7e` (ERC-1271 — 7702 DeleGator and
  Hybrid both implement it);
- B3: the ECDSA signer recovers to the user's EOA;
- B2: the smart account is a deployed Hybrid DeleGator whose `owner()` is the connected EOA, and the
  caveats equal the ones the server derives itself from the requested scope, cap and expiry (a page that
  submits anything else is refused).
- B2 ERC-7715 budgets: leaf delegated to the agent, root delegator = the connected account (signatures
  are checked on-chain at redemption), a periodic
  native-token limit present, an AllowedTargets caveat restricting transfers to exactly the one payee
  (smart account or agent), not revoked, and deployment dependencies (if any) only via SimpleFactory.

## Decision

- Any check fails → do not send. Report the `code` and `reason` to the user. For `revoked`, `expired`,
  `tampered`, `wrong_delegate`: stop using delegation for this account and offer B1 or a new setup.
- `simulation_failed` with an enforcer reason → the action is outside the granted scope; never adjust the
  call to get around it.
- `simulation_failed` with a MultiVault reason (slippage, term missing, approval missing in B2) → fix the
  input (re-preview, create the atom first, ask the user to re-approve) and retry.
