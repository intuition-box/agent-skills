# Delegation setup — B3 (the user's own EOA, with OWS)

For users comfortable with a terminal. The user's EOA is upgraded in place with EIP-7702 to MetaMask's
`EIP7702StatelessDeleGator`, then signs scoped delegations to the agent. The agent then acts **as the
user's EOA**: deposits, withdrawals and creations are the user's own.

You (the agent) collect every setting in the conversation and prepare each command. The user does three
things in their own terminal: **import** their key into OWS, **sign** — after reading what the permissions
allow — and **delete** the key afterwards. The key never passes through the conversation. See `reference/delegation.md` for scopes,
guarantees and residual risks.

**Requires:** the agent runs on the user's own computer (`detect-host` not `remote`), Node ≥ 20.6, the
OWS CLI, network access to npm and the Intuition RPC.

## Step 0: OWS

Ask the user whether they already know OWS. If not, explain in one sentence — *Open Wallet Standard: a
local, encrypted wallet vault on their computer that can sign without ever showing the key to the agent* —
and give the official link: https://openwallet.sh

```bash
node <skill>/delegation/run.mjs ensure-ows
```

On `missing` / `outdated`, tell the user what will be installed
(`npm install -g --ignore-scripts @open-wallet-standard/core@1.4.5`, see https://openwallet.sh/#quickstart),
then run `ensure-ows --install` with their OK, or let them run the command.

## Step 1: the agent wallet

```bash
node <skill>/delegation/run.mjs provision-agent
```

Creates (or reuses) the agent's OWS wallet (`intuition-agent`; another name with `--name`). It is the
delegate of every delegation and pays gas, including the one-time 7702 upgrade. If its balance on the
session chain is 0, ask the user to send it a little TRUST (≈ 0.1).

## Step 2: settings, in the conversation — one question at a time

First explain, in a few plain sentences, what the agent will be able to do and what stays at risk
(`reference/delegation.md` → "What the limits guarantee — and what they don't").

**The setup comes first and stands alone: don't look up anything about the user's request while setting
up** — no atom or claim search, no cost lookup, no transaction preparation — until step 6 is done. Use
the fixed options below; they don't depend on the request.

Then guide the user through the settings **one interactive question at a time**: each question is its own
`AskUserQuestion` call (the same picker used for the network choice) with the options below — recommended
option first, labelled "(Recommended)"; the picker adds "Other" for a custom amount. Wait for the answer,
acknowledge it in a few words, then ask the next. **Never ask these as plain text, and never as a list in
one message.** Only if your host has no interactive question tool, ask one plain-text question per
message. Ask in this order:

First get the options, priced with the chain's live costs (generic — not about the request):

```bash
node <skill>/delegation/run.mjs caps --chain <chain>
```

| # | Question | Options (labels and descriptions from `caps`) | Flag |
|---|---|---|---|
| 1 | Which permissions | deposit/withdraw and create (Recommended) · deposit/withdraw only · create only | `--scopes` |
| 2 | Spending limits | **Monthly (Recommended)** · **Quick test** · **Unlimited** · **Custom** — each option's `description` from `caps` as the option description (it says what the limits allow, and the expiry) | `--preset monthly\|test\|unlimited` |
| 2a | only if Unlimited: confirm | "Yes, no spending limit" · "No, pick limits instead" (back to 2) | — |
| 2b | only if Custom: limit for creating | the three `custom.create` amounts — label "<trust> TRUST", description e.g. "about 20 atoms or claims"; "Other" for any amount (then tell them what it allows: `caps --create <amount>`) | `--cap-create` |
| 2c | only if Custom: limit for staking | the three `custom.deposit` amounts, described the same way ("about 20 stakes of 0.5 TRUST"); `caps --deposit <amount>` for "Other" | `--cap-positions` |
| 2d | only if Custom: expiry | 30 days (Recommended) · 7 days · 90 days · never | `--expiry-days` |
| 3 | Gas refill for the agent's fees, paid only to the agent | 1 TRUST every 7 days (Recommended) · none, I'll top it up myself | `--gas-amount --gas-days` / `--no-gas` |

Presets set both limits and the expiry (Monthly: 30 days, Quick test: 7 days, Unlimited: 30 days). Skip the
custom limit that doesn't apply when the user didn't pick that permission.

Don't ask for their wallet address: you read it from OWS after the import (step 3). Then read back a one-line summary of all answers and ask for a
final "yes" before step 3.

## Step 3: the user imports their key (their terminal)

Give them the plain OWS command, to run in a terminal on this computer:

```bash
ows wallet import --name intuition-signing --private-key && clear
```

Say: paste your key at OWS's prompt — never in this chat. OWS shows the key while you paste it; `clear`
wipes the screen once the import is done. It stays encrypted in your OWS vault on this computer until you
delete it in step 5.

Wait until they say it's done, then read the address from OWS:

```bash
node <skill>/delegation/run.mjs wallet-check --wallet intuition-signing
```

Expect `present: true`. Show the user the `address` and ask them to confirm it's the wallet they want the
agent to act for (if not: stop, step 5, start over). Then check that account for earlier delegations:

```bash
node <skill>/delegation/run.mjs status --chain <chain> --account <address>
```

If it has active ones, ask one more question: re-signing doesn't cancel them — revoke them in the same run
(`--revoke-previous`, recommended)?

## Step 4: the user signs (their terminal)

**You never sign the delegations yourself.** Build the command from the user's answers and give it to them
to paste in their terminal — with `<skill>` replaced by the real path:

```bash
node <skill>/delegation/run.mjs sign-eoa --chain <chain> --wallet intuition-signing \
  (--preset monthly|test|unlimited | --cap-positions <X> --cap-create <Y> --expiry-days <N|none>) \
  (--gas-amount <G> --gas-days <D> | --no-gas) [--scopes …] [--revoke-previous]
```

Tell them what they'll see: the command builds the permissions, then shows them **decoded from the exact
data to be signed** (what the agent may call, that everything is locked to their wallet, the spending
limits, the gas refill, the expiry) and runs a safety check that refuses anything not locked to their
wallet. They sign only by typing `yes`. If what they see doesn't match what they chose, they type
anything else and nothing is signed. (The command refuses to run without a terminal, so it can't be run
for them.)

Before signing it also checks that the whole run can complete (account kind, agent gas) — nothing is
revoked or sent otherwise. With `--revoke-previous`, earlier still-valid delegations are revoked: after the
new ones are saved if no upgrade is needed (no gap), or before the upgrade if the account's 7702 code was
cleared (the upgrade would revive them; on any failure it stops before upgrading: `revoke_incomplete`).
The agent's wallet pays the upgrade and covers the revocation fees if the account can't. Each delegation
is verified against the chain (struct hash, ECDSA signer, ERC-1271) and saved.

When they say it's done, check the result with `status` (step 6) rather than relying on what they paste.
If they paste the JSON result, read it back to them: account, scopes, caps, expiry, gas refill,
`upgrade.tx` if any, `previousStillValid`, and `scopesNowWithoutDelegation` (scopes whose only delegation is
no longer valid — offer to sign them again).

Refusals: `account_delegated_elsewhere` (the EOA already delegates to another contract — use B2),
`not_an_eoa` (use B2), `agent_no_gas`, `missing_argument` (a limit wasn't passed), `unsafe_delegation`
(the safety check failed — report it, don't work around it), `cancelled` (the user didn't type yes).

## Step 5: the user deletes the key from OWS (their terminal)

Right after step 4 — even if it failed or they cancelled — give them:

```bash
ows wallet delete --wallet intuition-signing --confirm
```

Then confirm it's gone with `wallet-check --wallet intuition-signing` (`present: false`). If it's still
present, remind them; don't continue with other work while their key sits in the vault.

## Step 6: confirm

```bash
node <skill>/delegation/run.mjs status --chain <chain> --account <their address>
```

Check `delegatorKind: "7702-delegator"`, the signed scopes `active`, `olderStillValid: 0`. Then continue
with `operations/delegated-write.md`.

## Fallback without the OWS CLI

If the OWS CLI can't be installed, the user can run `node <skill>/delegation/run.mjs sign-eoa --chain <chain>`
themselves in a terminal: it asks the same settings, reads the key at a hidden prompt into a temporary
encrypted vault, and deletes it when it ends. Prefer the flow above.

## Renewing or changing limits

Repeat steps 2–5 with new values and `--revoke-previous`. The new delegation becomes the one the agent
uses; without `--revoke-previous` the old one stays valid on-chain until it expires — always revoke when
lowering limits.
