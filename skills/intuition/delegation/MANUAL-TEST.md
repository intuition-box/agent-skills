# B2 manual test — the setup page with a real MetaMask

The headless suite (`test/e2e-b2.ts`) runs the page's flow code with a local key. This checklist covers
what only a real MetaMask can: the page itself, MetaMask's signing prompts, and the ERC-7715 grant.

Use a **fresh MetaMask account** with a little TRUST (≈ 3 on mainnet, or tTRUST on testnet). About 15 minutes.

## Setup

```bash
cd skills/intuition/delegation
node run.mjs provision-agent                       # note the agent address
# send ~0.2 TRUST to the agent address
node run.mjs setup-server --chain mainnet          # or --chain testnet; the page opens in the browser
```

## Checklist

| # | Do | Expect |
|---|---|---|
| 1 | Load the page | Network and agent address shown; no console errors; the URL bar no longer shows `#t=…` |
| 2 | Connect | MetaMask asks to connect, then to switch/add Intuition; "Your account" and a smart-account address with "(not created yet)" |
| 3 | Create smart account | One MetaMask transaction to the factory `0x69Aa…c77c`; step turns green; the address no longer says "not created yet" |
| 4 | Approve | One transaction to the MultiVault `approve(<smart account>, 7)` on mainnet (`3` on testnet) |
| 5 | Leave both permissions on, cap 1 and 0.5, 30 days, Sign | MetaMask shows two **typed-data** signature requests (DelegationManager, primary type Delegation, delegator = the smart account); status says "Saved: positions, create". **Record whether MetaMask shows a warning or blocks the request** |
| 6 | Grant budget: 1 per 7 days, 90 days | MetaMask shows an Advanced Permissions / recurring budget screen; status says "Budget granted…" (and "paid only to your smart account or the agent" if MetaMask supports payee rules) |
| 7 | Send 0.5 to the smart account | One transfer transaction |
| 8 | In a terminal: `node run.mjs status --chain mainnet` | `path: b2`, `delegatorKind: hybrid`, positions + create `active`, `budget7715` present |
| 9 | `node run.mjs create-atoms --chain mainnet --account <your EOA> --atom "manual-test-<date>"` | `status: success`, `creator` = your EOA on mainnet (smart account on testnet) |
| 10 | `node run.mjs deposit … --term <termId> --assets 0.1`, then `withdraw … --all` | both `success`; the TRUST comes back to your EOA |
| 11 | `node run.mjs fund --chain mainnet --account <EOA> --to smart-account --amount 0.2` | `success`, smart account balance +0.2 |
| 12 | Page → Manage → Revoke "Deposit / withdraw" | MetaMask typed-data (PackedUserOperation, HybridDeleGator) then a transaction to the EntryPoint; `status` shows positions `revoked` |
| 13 | Remove MultiVault approval; Withdraw TRUST from smart account | two flows succeed; smart account balance ≈ 0 |
| 14 | MetaMask → Permissions: remove the budget | `fund` now fails |
| 15 | "I'm done" | The terminal prints `{"status":"ok", … "saved": [...]}` and the server exits |

Report any step that differs, with the MetaMask screenshot for 5 and 6.
