# Revoke a delegation

Stops the agent from acting under a delegation, immediately and on-chain. Always done **by the user**:
the agent cannot revoke on the user's behalf, by design.

## B3 (own EOA)

Give the user this command for their own terminal (key at a hidden prompt, temporary vault deleted at
the end, like `sign-eoa`):

```bash
node <skill>/delegation/run.mjs revoke --chain <chain> [--scopes positions,create,gas]
```

It disables, from the user's EOA, every still-valid delegation of those scopes ever signed for the
account — the current ones and any they replaced. Default: all three scopes. Output: `results` per
delegation (`revoked <link>` / `already revoked` / `FAILED …`), `status: ok` or `partial`.

The revocations are always sent by the user's account (the DelegationManager requires it). If that
account has too little TRUST for the fees — for instance because the agent spent its balance — the agent's
wallet first sends it exactly what's needed (`feesSponsoredByAgent` in the output). If the agent can't
either (`no_gas`), the user sends a little TRUST to their account from any wallet and runs it again.

Don't use an EIP-7702 "reset to address 0" to stop the agent: it only suspends delegations (re-upgrading the
account revives every unrevoked one), and on Intuition testnet it left accounts unable to send ordinary
transactions (inconsistent nonce state, observed 2026-11-30). Revoke instead.

## B2 (smart account)

```bash
node <skill>/delegation/run.mjs setup-server --chain <chain> &
```

On the page, section 6 "Manage or stop":

- **Revoke** next to a permission — the owner signs a UserOp in MetaMask, then their EOA submits it to the
  EntryPoint (`HybridDeleGator.disableDelegation`). The fee is pre-deposited to the EntryPoint by the EOA,
  so this works even if the smart account is empty. The page reports success only if the inner call
  succeeded.
- **Remove MultiVault approval** — `approve(smartAccount, 0)`: the smart account can no longer deposit,
  redeem or create for the EOA, even with a valid delegation.
- **Withdraw TRUST from smart account** — sends the whole balance back to the EOA.
- Recurring budgets are stopped in MetaMask → Permissions.

`run.mjs revoke --chain <chain> --account <EOA>` on a B2 account returns `status: "action_required"`
pointing to the page.

## Check

`status` shows the scope `revoked` and `olderStillValid: 0`; any further action returns
`authority_revoked`.

## Expiry vs revocation

Delegations with an expiry die on their own at `validBefore` (chain time). Revoke to stop earlier, after
lowering limits (the replaced delegation stays valid until revoked), or for delegations with no expiry.
