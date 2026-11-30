# Revoke a delegation

Stops the agent from acting under a delegation, immediately and on-chain. Always done **by the user**:
the agent cannot revoke on the user's behalf, by design.

## B3 (own EOA)

The user's EOA sends `DelegationManager.disableDelegation(delegation)` itself. It needs a tiny amount of
TRUST for gas. Give the user, for their own terminal:

```bash
ows wallet import --name sign-me --private-key
node <skill>/delegation/run.mjs revoke --chain <chain> --wallet sign-me [--scope positions,create,gas]
ows wallet delete --wallet sign-me --confirm
```

Default scope: all three. Output: `results.<scope>` = `revoked <explorer link>` or `already revoked`.

To also stop the account from being a smart account, the user can re-delegate their EOA to `0x000…000`
from their wallet; this is not needed to stop the agent.

## B2 (smart account)

```bash
node <skill>/delegation/run.mjs setup-server --chain <chain>
```

On the page, section 6 "Manage or stop":

- **Revoke** next to a permission — the owner signs a UserOp in MetaMask, then their EOA submits it to the
  EntryPoint (`HybridDeleGator.disableDelegation`). If the smart account can't cover the fee, the page first
  deposits it to the EntryPoint from the EOA.
- **Remove MultiVault approval** — `approve(smartAccount, 0)`: the smart account can no longer deposit,
  redeem or create for the EOA, even with a valid delegation.
- **Withdraw TRUST from smart account** — sends the balance (minus the fee for that transaction) back to
  the EOA.
- The recurring budget is stopped in MetaMask → Permissions.

`run.mjs revoke --account <EOA>` on a B2 account returns `status: "action_required"` pointing to the page.

## Check

`status` shows the scope as `revoked`; any further action returns `authority_revoked`.

## Expiry vs revocation

Delegations with an expiry die on their own at `validBefore` (chain time). Revocation is for stopping
earlier, for lowering limits (sign the new one, revoke the old one — both stay valid until one is
revoked), or for delegations signed with no expiry.
