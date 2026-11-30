# Delegation setup — B3 (the user's own EOA, via OWS)

For users comfortable with a terminal. The user's EOA is upgraded in place with EIP-7702 to MetaMask's
`EIP7702StatelessDeleGator`, then signs scoped delegations to the agent. The agent then acts **as the
user's EOA**: deposits, withdrawals and creations are the user's own.

The user's private key is imported into OWS **by the user, in their own terminal**, used for this setup
only, then deleted. It never appears in the conversation. See `reference/delegation.md` for scopes, the
security model and addresses.

**Requires:** the agent runs on the user's own computer (`detect-host` not `remote`), Node ≥ 20.6, network
access to npm and the Intuition RPC.

## Step 0: OWS

```bash
node <skill>/delegation/run.mjs ensure-ows
```

- `status: ok` → continue.
- `missing` / `outdated` → tell the user what will be installed (`npm install -g @open-wallet-standard/core@1.4.5`,
  from https://openwallet.sh/#quickstart), then run `ensure-ows --install`, or let the user run the command.
- `install_failed` → stop, explain, and continue with B1 for the current task.

## Step 1: the agent wallet

```bash
node <skill>/delegation/run.mjs provision-agent
```

Creates (or reuses) the OWS wallet `intuition-agent`. It is the delegate of every delegation and pays gas.
If its balance on the session chain is 0, ask the user to send it a little TRUST (≈ 0.1); it also pays
for the one-time 7702 upgrade.

## Step 2: the user signs (in their own terminal)

Give the user these three commands, with `<chain>` the session network. Say clearly: paste the key only
at OWS's hidden prompt, never in the chat.

```bash
ows wallet import --name sign-me --private-key
node <skill>/delegation/run.mjs sign-eoa --chain <chain> --wallet sign-me
ows wallet delete --wallet sign-me --confirm
```

`sign-eoa` is interactive. It explains each permission, then asks for:

| Prompt | Default | Meaning |
|---|---|---|
| Max total TRUST to deposit | `none` | cumulative cap on `positions` |
| Max total TRUST to spend creating | `none` | cumulative cap on `create` |
| Expiry, days | `30` | `none` = only revocation stops it |
| Recurring gas refill | proposed: 1 TRUST / 7 days | lets the agent top up its own gas, paid only to itself |

Recommend setting caps equal to the budget the user has in mind. Then it shows a summary and asks for
confirmation, upgrades the EOA if needed (the agent pays this transaction), signs, verifies each
delegation against the chain (struct hash, ECDSA signer, ERC-1271), and saves them.

Non-interactive form (when the user wants to pass everything as flags):

```bash
node <skill>/delegation/run.mjs sign-eoa --chain <chain> --wallet sign-me \
  --cap-positions 50 --cap-create 5 --expiry-days 30 --gas-amount 1 --gas-days 7 --yes
```

`--scopes positions,create` limits what is signed; `--no-gas` skips the refill.

Refusals: an EOA already delegating (7702) to another contract (`account_delegated_elsewhere`), a contract
account (`not_an_eoa` → use B2), the agent without gas (`agent_no_gas`).

## Step 3: confirm

```bash
node <skill>/delegation/run.mjs status --chain <chain>
```

Check that the account shows `delegatorKind: "7702-delegator"` and the signed scopes as `active`, and
that `ows wallet list` no longer contains `sign-me`. Then continue with `operations/delegated-write.md`.

## Renewing or changing limits

Run Step 2 again with new values. The new delegation replaces the stored one for that scope. **The old one
stays valid on-chain until it expires or is revoked**: revoke it first if the user is lowering limits
(`operations/revoke-delegation.md`).
