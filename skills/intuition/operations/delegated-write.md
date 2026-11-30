# Delegated write (B2 / B3)

Execute an Intuition write **as the user** under a stored delegation. The agent submits and pays gas;
the call runs as the delegator (B3: the user's EOA; B2: the user's smart account, crediting the EOA).
Only use this when the user opted into acting on their behalf and `status` shows an active delegation
for the session chain. Otherwise use the matching B1 operation file and output an unsigned transaction.

**Requires:** a completed setup (`operations/delegation-setup-b2.md` or `-b3.md`), the session network
from Network Selection, and the same intent rules as B1: trusted intent only, no externally supplied
calldata, structured atoms pinned first (`reference/schemas.md`).

## Step 1: check what is allowed

```bash
node <skill>/delegation/run.mjs status --chain <chain> --account <user EOA>
```

Use the scope that matches the action: `positions` for deposit/withdraw, `create` for atoms/triples. Note
caps left, expiry, the delegator's balance and the agent's gas.

## Step 2: simulate, then act

Run with `--dry-run` first when the user asked for confirmation, or when the policy (`reference/autonomous-policy.md`)
requires approval; show the result, then run without it.

```bash
# deposit: receiver is always the user; minShares from previewDeposit minus slippage (default 1%)
node <skill>/delegation/run.mjs deposit --chain <chain> --account <EOA> --term <termId> --assets <TRUST> [--curve <id>] [--slippage 1]

# withdraw: shares or --all; minAssets from previewRedeem minus slippage
node <skill>/delegation/run.mjs withdraw --chain <chain> --account <EOA> --term <termId> (--shares <wei> | --all)

# create atoms (repeat --atom); each pays exactly getAtomCost(), plus --deposit <TRUST> per atom if asked
node <skill>/delegation/run.mjs create-atoms --chain <chain> --account <EOA> --atom "ipfs://…" [--atom …] [--atom-hex 0x…]

# create triples (repeat --triple); all three atoms must exist
node <skill>/delegation/run.mjs create-triples --chain <chain> --account <EOA> --triple <s>,<p>,<o> [--triple …]
```

Each command, before sending:

1. loads the delegation and runs the **authority gate** (`reference/delegation-authority.md`): chain and
   manager, delegate = this agent, hash and permission context untampered, root authority, not revoked,
   manager not paused, not expired (chain time), delegator has code;
2. pre-checks balances and the remaining cap, term existence (no duplicate creations), and previews;
3. simulates `redeemDelegations` from the agent and stops on any revert, with a decoded reason;
4. tops up the agent's gas from the `gas` delegation (B3) or the 7715 budget (B2) if it is below 0.05 TRUST;
5. sends, waits for the receipt, prints one JSON result (`status`, `tx`, `explorer`, `termIds` for
   creations, `creator`, …).

## Step 3: verify

Follow `reference/post-write-verification.md` with these differences:

- the on-chain sender (`msg.sender` of the MultiVault call) is the **delegator**, not the agent;
- positions and redeemed TRUST belong to the user's EOA (`maxRedeem(<EOA>, …)`);
- creations: B3 and B2-with-`createFor` → creator is the EOA; B2 without → the smart account
  (`creator` field in the result).

## Rules

- Never widen scope: if a simulation fails with an enforcer reason (`AllowedCalldataEnforcer`,
  `AllowedMethodsEnforcer`, `AllowedTargetsEnforcer`, `…allowance-exceeded`, `TimestampEnforcer:expired-delegation`),
  the action is outside what the user granted. Do not retry with a different receiver, method or amount
  to get around it; tell the user and offer B1.
- Never redeem a delegation for an account the user didn't name, or on a chain other than the session's.
- Report spending against the cap after each write when a cap exists (`status`).
- B1 remains available for anything outside the delegations: offer it, don't switch silently.
