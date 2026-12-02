# Delegation setup — B3 (the user's own EOA, with OWS)

For users comfortable with a terminal. The user's EOA is upgraded in place with EIP-7702 to MetaMask's
`EIP7702StatelessDeleGator`, then signs scoped delegations to the agent. The agent then acts **as the
user's EOA**: deposits, withdrawals and creations are the user's own.

You (the agent) collect every setting in the conversation and prepare **one line** for the user to run in
their own terminal: it **imports** their key into OWS, **signs** — after showing them exactly what the
permissions allow — and **deletes** the key. You don't touch OWS or their wallet until they say it's done. The key never passes through the conversation. See `reference/delegation.md` for scopes,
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
up** — no atom or claim search, no cost lookup, no transaction preparation — until step 4 is done. Use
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

## Step 3: the user imports, signs, deletes — in their terminal

**While the user's key is in OWS, you do nothing that touches OWS or their wallet.** Give them the three
commands and wait until they say it's done. Present them **exactly in this format** — one fenced ```bash
block per step with a one-line explanation under it, then the whole thing as a single command to run at
once. Replace `<skill>` with the real path and fill in the flags from their answers:

> **1. Import your key into OWS**
> ```bash
> ows wallet import --name intuition-signing --private-key && clear
> ```
> Paste your private key at OWS's prompt — never in this chat. OWS shows it while you paste; `clear` wipes
> the screen once it's imported.
>
> **2. Sign the permissions**
> ```bash
> node <skill>/delegation/run.mjs sign-eoa --chain <chain> --wallet intuition-signing --preset <preset> --gas-amount 1 --gas-days 7
> ```
> Shows your wallet address and exactly what each permission allows, checks they're all locked to your
> wallet, and signs only if you type `yes`. If you already have permissions, it asks whether to revoke them.
>
> **3. Delete your key from OWS**
> ```bash
> ows wallet delete --wallet intuition-signing --confirm
> ```
> Removes your key from this computer. Run it even if step 2 failed or you cancelled.
>
> **Or run it all at once** (recommended — step 3 runs whatever happens in step 2):
> ```bash
> ows wallet import --name intuition-signing --private-key && clear && \
> node <skill>/delegation/run.mjs sign-eoa --chain <chain> --wallet intuition-signing \
>   --preset <preset> --gas-amount 1 --gas-days 7 ; \
> ows wallet delete --wallet intuition-signing --confirm
> ```

Keep each block copy-safe: one command per block, and in the all-at-once block every line except the last
ends with ` \` — the shell then reads it as one command before running anything, so no line can be typed
into the key prompt. Put nothing else inside the blocks. Flags in step 2: `--preset monthly|test|unlimited`
or `--cap-positions <X> --cap-create <Y> --expiry-days <N|none>`; `--gas-amount <G> --gas-days <D>` or
`--no-gas`; `--scopes …` if they didn't pick both permissions.

What the signing command does: it checks first that the whole run can complete (account kind, agent gas) —
nothing is revoked or sent otherwise; revokes earlier delegations if the user says yes (after the new ones
are saved, or before the upgrade if the account's 7702 code was cleared — the upgrade would revive them;
on any failure it stops before upgrading: `revoke_incomplete`); upgrades the EOA if needed (the agent's
wallet pays, and covers the revocation fees if the account can't); signs; verifies each delegation against
the chain (struct hash, ECDSA signer, ERC-1271); saves. It refuses to run without a terminal, so it can't be
run for them.

## Step 4: after the user says it's done

Only now, check that the key is gone, then read the result:

```bash
node <skill>/delegation/run.mjs wallet-check --wallet intuition-signing
node <skill>/delegation/run.mjs status --chain <chain>
```

- `wallet-check` must say `present: false`. If the key is still there, ask them to run
  `ows wallet delete --wallet intuition-signing --confirm` and confirm again; do nothing else meanwhile.
- In `status`, find their account: `delegatorKind: "7702-delegator"`, the signed scopes `active`,
  `olderStillValid: 0`. Read it back to them in plain words (wallet, permissions, limits, expiry, gas refill).
  If nothing new shows up, they cancelled or the signing failed: ask what they saw.

Errors they may report from the signing step: `account_delegated_elsewhere` (the wallet already delegates
to another contract — use the smart-account setup), `not_an_eoa` (same), `agent_no_gas`,
`unsafe_delegation` (the safety check refused — report it, never work around it), `cancelled`,
`revoke_incomplete`.

Then continue with `operations/delegated-write.md`.

## Fallback without the OWS CLI

If the OWS CLI can't be installed, the user can run `node <skill>/delegation/run.mjs sign-eoa --chain <chain>`
themselves in a terminal: it asks the same settings, reads the key at a hidden prompt into a temporary
encrypted vault, and deletes it when it ends. Prefer the flow above.

## Renewing or changing limits

Repeat steps 2–4 with new values. The signing command lists the earlier permissions and asks whether to
revoke them — recommend yes, always when lowering limits: a replaced delegation otherwise stays valid
on-chain until it expires.
