# Delegated Writes (ERC-7710) — Reference

Opt-in paths that let the agent **act on the user's behalf** instead of only preparing unsigned
transactions. Built on the MetaMask Delegation Framework v1.3.0, deployed on both Intuition chains.

The default write path stays **B1**: the agent prepares an unsigned transaction and the user signs it.
Delegation is used only when the user said yes to "Do you want your agent to act on your behalf?" and
a valid delegation is on record. Never fall back silently from one path to another; tell the user.

| Path | Who signs the delegation | Who pays TRUST | Who receives positions / redeemed TRUST / created terms | Setup | Revoke |
|---|---|---|---|---|---|
| **B1** (default) | — | the user, per transaction | the user | none | — |
| **B2** smart account | Hybrid smart account owned by the user's MetaMask EOA | the smart account | the user's EOA (receiver/creator pinned + MultiVault `approve`) | local web page + MetaMask (`operations/delegation-setup-b2.md`) | owner, from the page (UserOp) |
| **B3** own EOA | the user's EOA, upgraded with EIP-7702 | the user's EOA | the user's EOA | OWS key import in the user's own terminal (`operations/delegation-setup-b3.md`) | the user's EOA, `revoke` command |

The agent always pays gas from its own OWS wallet (`intuition-agent`), and can top itself up from a B3
`gas` delegation or a B2 ERC-7715 budget.

## Choosing a path — detect, recommend, never hide

Run `node <skill>/delegation/run.mjs detect-host` before asking. It returns `host`
(`local-terminal | local-gui | remote | unknown-local`), a `recommended` path and **all three options**,
each with `worksHere`, `requirement` and `howToMeet`.

- Present every option. For an option with `worksHere: false`, explain its requirement and how to meet
  it (e.g. "run the agent on your own computer"), and offer B1 for the current task meanwhile.
- The host only pre-selects the recommendation. A desktop-app user may be an engineer; a terminal user may
  not want to handle a private key. The user decides.
- Never start a key import on a remote host (cloud agent, SSH, CI). Never ask for, accept, or print a
  private key in the conversation.

## Scripts

All delegated actions go through `delegation/run.mjs` (plain Node ≥ 20.6). On first use it copies the
scripts to `~/.intuition/runtime/` and installs their pinned dependencies from the committed lockfile.
Every command prints exactly one JSON object on stdout (`status: ok | success | simulated | error`, plus
`code` and `reason` on errors); progress goes to stderr.

| Command | Who runs it | Purpose |
|---|---|---|
| `detect-host` | agent | host class, recommendation, all options |
| `ensure-ows [--install]` | agent | check / install the OWS CLI (`npm install -g @open-wallet-standard/core@1.4.5`) |
| `provision-agent` | agent | create or reuse the agent's OWS wallet, print its address and balances |
| `sign-eoa` | **user, own terminal** | B3: 7702 upgrade + sign `positions` / `create` / `gas` delegations |
| `setup-server` | agent | B2: serve the setup page on 127.0.0.1 |
| `deposit`, `withdraw`, `create-atoms`, `create-triples` | agent | act under a delegation (`operations/delegated-write.md`) |
| `fund` | agent | B2: pull TRUST from the 7715 budget to the smart account or the agent |
| `refill-gas` | agent | B3: pull TRUST for gas from the `gas` delegation |
| `status` | agent | what the agent can do now: delegations, caps used, expiry, budget, gas |
| `revoke` | **user, own terminal** (B3) | B3: disable delegations from the user's EOA; B2: points to the page |

Common flags: `--chain mainnet|testnet` (default **mainnet**, matching the network the user chose for the
session), `--account <user EOA>`, `--dry-run` (simulate only).

Local state (no keys): `~/.intuition/agent.json`, `~/.intuition/delegations/<chainId>/<account>/<scope>.json`,
`~/.intuition/delegations/<chainId>/<account>/budget-7715.json`. Override the root with `INTUITION_HOME`.

## Scopes

One delegation per scope, so the user can revoke one without the other. The agent is the only `delegate`;
authority is root.

| Scope | Target | Methods | Pin (AllowedCalldata, offset 4) | Spending |
|---|---|---|---|---|
| `positions` | MultiVault | `deposit`, `depositBatch`, `redeem`, `redeemBatch` | `receiver == user EOA` | optional cumulative cap |
| `create` (B3) | MultiVault | `createAtoms`, `createTriples` | — (msg.sender is the user's EOA) | optional cumulative cap |
| `create` (B2, chain has `createAtomsFor`) | MultiVault | `createAtomsFor`, `createTriplesFor` | `creator == user EOA` | optional cumulative cap |
| `create` (B2, chain without `createAtomsFor`) | MultiVault | `createAtoms`, `createTriples` | — (creator is the smart account) | optional cumulative cap |
| `gas` (B3 only) | the agent address | none (`ExactCalldata == 0x`, plain transfer) | target *is* the recipient | `NativeTokenPeriodTransfer`, e.g. 1 TRUST / 7 days |

Optional on `positions` and `create`: `TimestampEnforcer` expiry. Recommended defaults shown at signing:
cap = the budget the user enters, expiry = **30 days**. "No cap" / "no expiry" are explicit choices.

Never emitted: an empty caveat list, `ValueLteEnforcer` with a huge value, `ANY_DELEGATE`, a MultiVault
scope without the receiver/creator pin (except the B2-without-`createFor` case above), redelegations.

### Why funds cannot leave the user

- Deposits and redeems: the receiver is pinned to the user's EOA, so shares and redeemed TRUST can only
  land there. B2 additionally needs the EOA's MultiVault `approve(smartAccount, …)`; removing it stops
  the smart account from acting for the EOA immediately.
- Creation: TRUST goes to protocol fees and the new vault; any position goes to the pinned creator.
  Residual risk: spending the budget on unwanted terms — bounded by the cap.
- Gas: the B3 `gas` delegation can only pay the agent, within a per-period allowance.
- Residual risk everywhere: poor choices (fees, bonding-curve price). Caps, expiry and revocation are the
  levers. Show them to the user at setup.

### B2 creation attribution

Where the MultiVault has `createAtomsFor` / `createTriplesFor` (mainnet as of November 2026), B2 creations are
attributed to the user's EOA via the `CREATION` approval bit (`approve(smartAccount, 7)`). Where it does
not (testnet as of November 2026), terms created in B2 show the **smart account** as creator. Tell the user this is not
an issue for attestation: what signals a user's endorsement is **stake**, not creation. Creating with the
minimum cost only registers the term; the agent's first deposit (receiver = EOA) makes the user the
first real staker. `status` reports `createForSupported` — always probe, never assume per network.

## Contract addresses (both chains)

v1.3.0, identical CREATE2 addresses on 1155 and 13579 (source: `@metamask/delegation-deployments` 2.1.0;
bytecode verified on both chains). DelegationManager `VERSION()` = `1.3.0`.

| Contract | Address |
|---|---|
| DelegationManager | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` |
| EIP7702StatelessDeleGator (impl) | `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` |
| HybridDeleGator (impl) | `0x48dBe696A4D990079e039489bA2053B36E8FFEC4` |
| SimpleFactory | `0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c` |
| EntryPoint v0.7 | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` |
| AllowedTargetsEnforcer | `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB` |
| AllowedMethodsEnforcer | `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5` |
| AllowedCalldataEnforcer | `0xc2b0d624c1c4319760C96503BA27C347F3260f55` |
| ExactCalldataEnforcer | `0x99F2e9bF15ce5eC84685604836F71aB835DBBdED` |
| NativeTokenTransferAmountEnforcer | `0xF71af580b9c3078fbc2BBF16FbB8EEd82b330320` |
| NativeTokenPeriodTransferEnforcer | `0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9` |
| TimestampEnforcer | `0x1046bb45C8d673d4ea75321280DB34899413c069` |
| ValueLteEnforcer | `0x92Bf12322527cAA612fd31a0e810472BBB106A8F` |

`0xA9BC…`, sometimes quoted for NativeTokenTransferAmountEnforcer, has **no code** on Intuition. Do not use it.

### Caveat terms formats

| Enforcer | Terms |
|---|---|
| AllowedTargets | packed 20-byte addresses |
| AllowedMethods | packed 4-byte selectors |
| AllowedCalldata | `uint256 startIndex ‖ expected bytes` (receiver/creator pin: `4 ‖ pad32(account)`) |
| ExactCalldata | the exact calldata (`0x` = plain transfer only) |
| NativeTokenTransferAmount | `uint256 allowance` — cumulative `execution.value` over all redemptions |
| NativeTokenPeriodTransfer | `uint256 periodAmount ‖ uint256 periodDuration ‖ uint256 startDate` |
| Timestamp | `uint128 validAfter ‖ uint128 validBefore` (0 = unset, bounds exclusive, compared to `block.timestamp`) |

All of these accept only single-call, default-execution mode.

## EIP-712

Domain: `{ name: "DelegationManager", version: "1", chainId, verifyingContract: DelegationManager }`.
The signed `Caveat` type has two fields, `(address enforcer, bytes terms)`; `args` is **not signed** and must
not carry scope. Before every signature the scripts compare the local domain hash with `getDomainHash()`.
The struct hash equals `getDelegationHash(delegation)` and is the key of `disabledDelegations` (revocation).

Redemption: the agent calls `DelegationManager.redeemDelegations([permissionContext], [0x00…00],
[abi.encodePacked(target, value, callData)])`. `permissionContext = abi.encode(Delegation[])`, leaf first.

## MultiVault approvals used by B2

`approve(address sender, uint8 type)` is a bitmask: `1` deposit, `2` redemption, `4` creation (only where
`createAtomsFor` exists), `3` deposit+redemption, `7` all. Last write wins. B2 grants `7` where creation-for
is supported, else `3`; the page's "Remove MultiVault approval" sends `0`. See `operations/approve.md`.

Approving an account hands it control over the receiver's position, not just the right to add to it: on
curves with a deposit fee hook, a delegated deposit can open a higher-tier lot that the receiver's next
redemption draws from first. Only approve the user's own smart account.

## Revocation

- B3: the user's EOA calls `DelegationManager.disableDelegation(delegation)` itself
  (`run.mjs revoke --wallet <imported key>`), then deletes the key from OWS.
- B2: the owner signs a UserOp in MetaMask (`HybridDeleGator.disableDelegation`), and their EOA submits
  `EntryPoint.handleOps`. The agent is never needed to revoke. Also available on the page: remove the
  MultiVault approval, withdraw TRUST from the smart account.
- ERC-7715 budgets are revoked in MetaMask (Permissions).
- Expiry: delegations die on their own at `validBefore`.

The agent cannot revoke on the user's behalf, by design.

## Errors

| `code` (script output) | Meaning | What to do |
|---|---|---|
| `no_delegation` | no delegation on record for this account / scope / chain | use B1, or offer B2/B3 setup |
| `authority_revoked` | the user revoked it | stop; tell the user; B1 for this task |
| `authority_expired` | past `validBefore` (chain time) | offer to renew (B3: `sign-eoa`; B2: setup page) |
| `authority_wrong_delegate` / `authority_tampered` | the file doesn't match this agent / was edited | stop; re-run setup |
| `cap_exceeded` | the cumulative cap would be exceeded | tell the user what's left (`status`) |
| `insufficient_funds` | delegator balance too low | B2: `fund --to smart-account` or ask for a transfer; B3: ask the user |
| `agent_no_gas` | the agent has no TRUST for gas | refill from `gas` / 7715 budget, or ask for a transfer |
| `simulation_failed` | the redemption would revert; `reason` is decoded | read the reason; enforcer reverts mean the action is outside the scope — never retry with different parameters to get around a caveat |

Common decoded reasons: `AllowedCalldataEnforcer:invalid-calldata` (receiver/creator not the user),
`AllowedMethodsEnforcer:method-not-allowed`, `NativeTokenTransferAmountEnforcer:allowance-exceeded`,
`TimestampEnforcer:expired-delegation`, `NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded`,
`MultiVault_SenderNotApproved` / `RedeemerNotApproved` / `CreatorNotApproved` (B2 approval missing),
`CannotUseADisabledDelegation` (revoked).
