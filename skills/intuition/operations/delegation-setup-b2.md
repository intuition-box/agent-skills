# Delegation setup — B2 (smart account, from a web page with MetaMask)

For users who don't want a terminal. The user's MetaMask EOA creates and owns a Hybrid smart account,
approves it on the MultiVault, and signs scoped delegations from it to the agent. The agent acts through
the smart account, and what it deposits, withdraws or creates is credited to the user's EOA (creations:
see attribution in `reference/delegation.md`). See that file for guarantees and residual risks.

**Requires:** MetaMask in a browser on the computer the agent runs on (the page is served on
`127.0.0.1`), Node ≥ 20.6. No terminal work for the user.

## Step 0: the agent wallet

```bash
node <skill>/delegation/run.mjs provision-agent
```

The agent runs this itself (the scripts bundle the OWS SDK; the `ows` CLI isn't needed in B2).

## Step 1: explain, then open the setup page

Tell the user what they're about to grant and what stays at risk (`reference/delegation.md` → "What the
limits guarantee — and what they don't"). Then start the server **in the background** — it keeps running
until the user clicks "I'm done":

```bash
node <skill>/delegation/run.mjs setup-server --chain <chain> &
```

Its first stdout line is `{"status":"listening","url":"http://127.0.0.1:<port>/#t=<token>"}`; it opens the
browser. Give the user the URL if it didn't open (reloading the page is fine). When the user clicks
"I'm done", it prints `{"status":"ok","saved":[…]}` and exits.

The page walks the user through, each step confirmed in MetaMask:

1. **Connect** — switches MetaMask to Intuition (adds the network if needed).
2. **Create smart account** — Hybrid DeleGator via SimpleFactory, owner = the connected EOA; the address
   is shown before deployment.
3. **Approve** — `MultiVault.approve(smartAccount, 7)` where creation-for is supported, else `3`.
4. **Choose and sign** — deposit/withdraw and/or create; a cap per permission (or an explicit "No limit"
   tick); expiry (default 30 days, or "never"). Before MetaMask opens, the page lists in plain words what
   each signature allows. The server rebuilds the expected caveats, checks the smart account's owner,
   verifies the signature on-chain (ERC-1271), and only then stores the delegation.
5. **Fund** — recommended: **two ERC-7715 recurring budgets** (MetaMask Advanced Permissions,
   `native-token-periodic`), each able to pay **only one address**: one for the smart account, one for the
   agent's fees. The page requests them only if MetaMask supports the payee restriction, and the server
   stores a budget only if the signed permission proves it. Alternative: one-time transfers to the smart
   account and to the agent.
6. **Manage or stop** — every permission ever signed, with Revoke buttons for the valid ones; remove the
   MultiVault approval; withdraw all TRUST from the smart account. Budgets are stopped in MetaMask →
   Permissions.

## Step 2: confirm

```bash
node <skill>/delegation/run.mjs status --chain <chain>
```

Expect `path: "b2"`, `delegatorKind: "hybrid"`, the signed scopes `active`, `budgets7715` if granted.
`multiVault.createForSupported` tells you whether creations will be attributed to the EOA (true) or to the
smart account (false — explain that stake, not creation, carries the attestation).

## Funding during use

- `fund --chain <chain> --account <EOA> --to smart-account --amount <TRUST>` pulls from the smart-account
  budget when the smart account is short (`insufficient_funds` from an action).
- The agent refills its own gas from the gas budget when it drops below 0.05 TRUST.
- Without budgets, ask the user to transfer TRUST to the smart account (address in `status`) or to the agent.
