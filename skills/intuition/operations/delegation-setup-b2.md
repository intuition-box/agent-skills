# Delegation setup — B2 (smart account, from a web page with MetaMask)

For users who don't want a terminal. The user's MetaMask EOA creates and owns a Hybrid smart account,
approves it on the MultiVault, and signs scoped delegations from it to the agent. The agent acts through
the smart account, and everything it deposits, withdraws or creates is credited to the user's EOA. See
`reference/delegation.md` for scopes, attribution and addresses.

**Requires:** MetaMask in a browser on the computer the agent runs on (the page is served on
`127.0.0.1`), Node ≥ 20.6.

## Step 0: the agent wallet

```bash
node <skill>/delegation/run.mjs ensure-ows          # install with --install after telling the user
node <skill>/delegation/run.mjs provision-agent
```

In B2 the agent runs these itself; the user is not expected to use a terminal.

## Step 1: open the setup page

```bash
node <skill>/delegation/run.mjs setup-server --chain <chain>
```

Prints `{"status":"listening","url":"http://127.0.0.1:<port>/#t=<token>"}` and opens the browser. Give
the user the URL if it didn't open. Keep the process running until the user clicks "I'm done" (the server
then prints the saved files and exits) or stop it with Ctrl-C.

The page walks the user through, each step confirmed in MetaMask:

1. **Connect** — switches MetaMask to Intuition (adds the network if needed).
2. **Create smart account** — Hybrid DeleGator via SimpleFactory, owner = the connected EOA; the address
   is shown before deployment.
3. **Approve** — `MultiVault.approve(smartAccount, 7)` where creation-for is supported, else `3`.
4. **Choose and sign** — deposit/withdraw and/or create; a cap per permission (or explicit "no limit");
   expiry (default 30 days, or "never"). The server rebuilds the expected caveats, checks the smart
   account's owner, verifies the signature on-chain (ERC-1271), and only then stores the delegation.
5. **Fund** — recommended: an **ERC-7715 recurring budget** (MetaMask Advanced Permissions,
   `native-token-periodic`) granted to the agent, from which it tops up the smart account and its own gas.
   Where MetaMask supports it, the budget is restricted to pay only the smart account and the agent
   (`payee` rule) and to be redeemed only by the agent (`redeemer` rule). Alternative: one-time transfers
   to the smart account and to the agent.
6. **Manage or stop** — revoke each delegation, remove the MultiVault approval, withdraw TRUST from the
   smart account. The recurring budget is stopped in MetaMask → Permissions.

Explain before step 5 what the budget allows: up to the chosen amount per period, claimable by the agent,
only for the smart account and the agent's gas (when MetaMask applies the payee rule — the page says so).

## Step 2: confirm

```bash
node <skill>/delegation/run.mjs status --chain <chain>
```

Expect `path: "b2"`, `delegatorKind: "hybrid"`, the signed scopes `active`, and a `budget7715` entry if the
user granted one. `multiVault.createForSupported` tells you whether creations will be attributed to the EOA
(true) or to the smart account (false — explain that stake, not creation, carries the attestation).

## Funding during use

- `fund --account <EOA> --to smart-account --amount <TRUST>` pulls from the 7715 budget when the smart
  account is short (`insufficient_funds` from an action).
- The agent refills its own gas automatically from the budget when it drops below 0.05 TRUST.
- Without a budget, ask the user to transfer TRUST to the smart account (address in `status`).
