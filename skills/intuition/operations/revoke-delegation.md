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

If the EOA has no TRUST left for the fee, or as an emergency stop:

```bash
node <skill>/delegation/run.mjs revoke --chain <chain> --reset
```

This resets the EOA's EIP-7702 code. With no code, **no** delegation of the account can execute any more.
The user signs the reset; if their account can't pay the fee, the agent's wallet submits it (that can only
remove the agent's own access). Running `sign-eoa` later upgrades the account again.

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
`authority_revoked` (or `authority_not_executable` after a B3 reset).

## Expiry vs revocation

Delegations with an expiry die on their own at `validBefore` (chain time). Revoke to stop earlier, after
lowering limits (the replaced delegation stays valid until revoked), or for delegations with no expiry.
