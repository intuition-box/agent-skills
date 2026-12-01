# Delegation setup — B3 (the user's own EOA)

For users comfortable with a terminal. The user's EOA is upgraded in place with EIP-7702 to MetaMask's
`EIP7702StatelessDeleGator`, then signs scoped delegations to the agent. The agent then acts **as the
user's EOA**: deposits, withdrawals and creations are the user's own.

The user runs one command in their own terminal. It asks for the limits, then for the private key at a
hidden prompt; the key is imported into a throwaway OWS vault in a fresh temp directory, encrypted with a
random passphrase that exists only in the command's memory, used to sign, and the vault is deleted when the
command ends — on success, error, Ctrl-C or a closed terminal. It never reaches the agent's wallet vault,
the environment or the chat. See `reference/delegation.md` for scopes, guarantees and
residual risks, and addresses.

**Requires:** the agent runs on the user's own computer (`detect-host` not `remote`), Node ≥ 20.6, network
access to npm and the Intuition RPC.

## Step 0: tools

```bash
node <skill>/delegation/run.mjs ensure-ows
```

The scripts bundle the OWS SDK, so this is optional. If the user wants the `ows` CLI to inspect or manage
wallets: on `missing` / `outdated`, tell them what will be installed
(`npm install -g --ignore-scripts @open-wallet-standard/core@1.4.5`, see https://openwallet.sh/#quickstart),
then run `ensure-ows --install` or let them run the command.

## Step 1: the agent wallet

```bash
node <skill>/delegation/run.mjs provision-agent
```

Creates (or reuses) the OWS wallet `intuition-agent`. It is the delegate of every delegation and pays gas.
If its balance on the session chain is 0, ask the user to send it a little TRUST (≈ 0.1); it also pays
for the one-time 7702 upgrade.

## Step 2: explain, then the user signs (in their own terminal)

Before giving the command, tell the user in plain words what they're granting and what stays at risk
(`reference/delegation.md` → "What the limits guarantee — and what they don't"), and suggest a cap equal to
what they're willing to let the agent manage.

Then give them this one command, with `<chain>` the session network. Say: run it in a terminal on this
computer; paste your key only at its hidden prompt, never in the chat.

```bash
node <skill>/delegation/run.mjs sign-eoa --chain <chain>
```

It asks, in order:

| Prompt | Default | Meaning |
|---|---|---|
| Max total TRUST to deposit | **none — must answer** | cumulative cap on `positions`; `unlimited` needs a confirmation |
| Max total TRUST to spend creating | **none — must answer** | cumulative cap on `create`; `unlimited` needs a confirmation |
| Expiry, days | `30` | `none` = only revocation stops it; applies to every scope incl. gas |
| Recurring gas refill | proposed: 1 TRUST / 7 days | lets the agent top up its own gas, paid only to itself |
| Private key | hidden | imported into a temporary vault, deleted at the end |

Then it shows the account and a summary and asks for confirmation. It checks first that the whole run can
complete (account kind, agent gas) — nothing is revoked or sent otherwise. If earlier delegations of the
account are still valid, it lists them and recommends revoking them (the account pays a tiny fee; the agent
covers it if the account can't):

- without an upgrade, the ones being replaced are revoked **after** the new ones are saved, so there's no gap;
- when the account is about to be upgraded (its 7702 code was cleared, e.g. by a wallet), every delegation
  the upgrade would revive is revoked **before** the upgrade; if any of those revocations fails, the
  account is not upgraded (`revoke_incomplete`).

It upgrades the EOA if needed (the agent pays this transaction), signs, verifies each delegation against
the chain (struct hash, ECDSA signer, ERC-1271) and saves them. `scopesNowWithoutDelegation` in the output
lists scopes whose current delegation is no longer valid (revoked in this or an earlier run, or expired) —
sign them again if the user still wants them.

`--scopes positions,create,gas` limits what is signed; `--no-gas` skips the refill. Limits can also be
passed as flags (`--cap-positions 50 --cap-create 5 --expiry-days 30 --gas-amount 1 --gas-days 7`); the
key prompt still needs a terminal. (`--wallet <ows wallet> --yes` uses an existing OWS wallet instead of
the prompt; meant for tests and advanced users.)

Refusals: no terminal (`needs_terminal`), an EOA already delegating (7702) to another contract
(`account_delegated_elsewhere`), a contract account (`not_an_eoa` → use B2), the agent without gas
(`agent_no_gas`).

## Step 3: confirm

```bash
node <skill>/delegation/run.mjs status --chain <chain>
```

Check `delegatorKind: "7702-delegator"`, the signed scopes `active`, and `olderStillValid: 0`. Then continue
with `operations/delegated-write.md`.

## Renewing or changing limits

Run Step 2 again with new values. The new delegation becomes the one the agent uses; the old one stays
valid on-chain until revoked or expired, so accept the offer to revoke it — always when lowering limits.
