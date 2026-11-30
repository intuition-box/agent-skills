/**
 * Agent actions under a stored delegation. The agent submits and pays gas; the call executes as the
 * delegator (B3: the user's EOA; B2: the user's smart account, crediting the EOA). Every action runs
 * the authority gate and a simulation first; --dry-run stops after the simulation.
 *
 *   run.mjs deposit        --account 0x… --term 0x… --assets 1.5 [--curve N] [--slippage 1]
 *   run.mjs withdraw       --account 0x… --term 0x… (--shares <wei> | --all) [--curve N] [--slippage 1]
 *   run.mjs create-atoms   --account 0x… --atom <text|ipfs://…|caip10> [--atom …] [--atom-hex 0x…] [--deposit <TRUST each>]
 *   run.mjs create-triples --account 0x… --triple <s>,<p>,<o> [--triple …] [--deposit <TRUST each>]
 *   run.mjs fund           --account 0x… --to smart-account|agent --amount <TRUST>     (B2, from the 7715 budget)
 *   run.mjs refill-gas     --account 0x… --amount <TRUST>                               (B3, from the gas delegation)
 * Common: --chain mainnet|testnet (default mainnet), --dry-run
 *
 * Structured atoms must be pinned first (reference/schemas.md); pass the resulting ipfs:// URI as --atom.
 */
import { decodeEventLog, formatEther, isHex, parseEventLogs, stringToHex, type Address, type Hex } from "viem";
import { multiVaultAbi } from "../core/abi.js";
import { publicClient } from "../core/client.js";
import { bool, fail, fmt, main, multiFlag, needAddress, out, parseArgs, parseTrust, str } from "../core/cli.js";
import { resolveNetwork } from "../core/networks.js";
import { agentWalletClient } from "../core/ows.js";
import { runDelegated, sendRedeem, simulateRedeem } from "../core/redeem.js";
import { loadBudget, loadDelegation, type DelegationRecord } from "../core/store.js";
import { capUsage } from "../core/verify.js";

const op = process.argv[2];
process.argv.splice(2, 1);

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(str(args, "chain"));
  const client = publicClient(net);
  const account = needAddress(args, "account");
  const dryRun = bool(args, "dry-run");
  const agent = agentWalletClient(net).address;
  const mv = net.multiVault;

  const need = (scope: "positions" | "create" | "gas"): DelegationRecord =>
    loadDelegation(net.chainId, account, scope) ??
    fail("no_delegation", `no "${scope}" delegation for ${account} on ${net.name} — use B1 (unsigned tx) or set up B2/B3 first`);

  /** Who pays the TRUST: the delegator (EOA in B3, smart account in B2). */
  const assertFunds = async (rec: DelegationRecord, value: bigint) => {
    const bal = await client.getBalance({ address: rec.delegator });
    if (bal < value)
      fail("insufficient_funds", `${rec.path === "b2" ? "smart account" : "account"} ${rec.delegator} has ${fmt(bal)} TRUST, needs ${fmt(value)}`, {
        fundHint: rec.path === "b2" ? "run `fund --to smart-account` (7715 budget) or ask the user to send TRUST to the smart account" : undefined,
      });
    const cap = await capUsage(client, rec);
    if (cap && cap.spentWei + value > cap.capWei)
      fail("cap_exceeded", `this would exceed the ${rec.scope} cap: spent ${fmt(cap.spentWei)} of ${fmt(cap.capWei)} TRUST`);
  };

  const curveOf = async () => {
    if (str(args, "curve")) return BigInt(str(args, "curve")!);
    const cfg = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "getBondingCurveConfig" });
    return cfg.defaultCurveId;
  };
  const slippageBps = () => {
    const s = Number(str(args, "slippage") ?? "1");
    if (!(s >= 0 && s <= 50)) fail("bad_argument", "--slippage is a percent between 0 and 50");
    return BigInt(Math.round(s * 100));
  };
  const withSlippage = (x: bigint) => (x * (10_000n - slippageBps())) / 10_000n;
  const termArg = (): Hex => {
    const t = str(args, "term");
    if (!t || !isHex(t) || t.length !== 66) fail("bad_argument", "--term must be a bytes32 term id (0x + 64 hex)");
    return t as Hex;
  };

  switch (op) {
    case "deposit": {
      const rec = need("positions");
      const termId = termArg();
      const curveId = await curveOf();
      const assets = parseTrust(str(args, "assets") ?? fail("missing_argument", "--assets <TRUST>"), "--assets");
      if (!(await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "isTermCreated", args: [termId] })))
        fail("term_not_found", `term ${termId} does not exist on ${net.name}`);
      await assertFunds(rec, assets);
      const [shares] = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "previewDeposit", args: [termId, curveId, assets] });
      const minShares = withSlippage(shares);
      if (minShares === 0n) fail("zero_shares", "previewDeposit returns 0 shares for this amount");
      const data = encode("deposit", [account, termId, curveId, minShares]);
      return out(await runDelegated(client, net, rec, agent, { target: mv, value: assets, data }, { dryRun }).then(strip));
    }

    case "withdraw": {
      const rec = need("positions");
      const termId = termArg();
      const curveId = await curveOf();
      const max = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "maxRedeem", args: [account, termId, curveId] });
      const shares = bool(args, "all") ? max : BigInt(str(args, "shares") ?? fail("missing_argument", "--shares <wei> or --all"));
      if (shares === 0n) fail("no_shares", `${account} has no redeemable shares in ${termId} (curve ${curveId})`);
      if (shares > max) fail("too_many_shares", `${account} can redeem at most ${max} shares`);
      const [assetsOut] = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "previewRedeem", args: [termId, curveId, shares] });
      const minAssets = withSlippage(assetsOut);
      const data = encode("redeem", [account, termId, curveId, shares, minAssets]);
      const r = await runDelegated(client, net, rec, agent, { target: mv, value: 0n, data }, { dryRun });
      return out({ ...strip(r), shares: shares.toString(), expectedAssets: formatEther(assetsOut), minAssets: formatEther(minAssets), receiver: account });
    }

    case "create-atoms": {
      const rec = need("create");
      const atoms: Hex[] = [...multiFlag("atom").map((a) => stringToHex(a)), ...multiFlag("atom-hex").map((h) => (isHex(h) ? h : fail("bad_argument", `bad --atom-hex ${h}`)))];
      if (!atoms.length) fail("missing_argument", "--atom <data> (repeatable)");
      const cost = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "getAtomCost" });
      const extra = str(args, "deposit") ? parseTrust(str(args, "deposit")!, "--deposit") : 0n;
      const ids: Hex[] = [];
      for (const a of atoms) {
        const id = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "calculateAtomId", args: [a] });
        if (await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "isTermCreated", args: [id] }))
          fail("atom_exists", `atom ${id} already exists — deposit into it instead`, { termId: id });
        ids.push(id);
      }
      const assets = atoms.map(() => cost + extra);
      const value = assets.reduce((x, y) => x + y, 0n);
      await assertFunds(rec, value);
      const createFor = rec.summary.methods.some((m) => m.startsWith("createAtomsFor"));
      const data = createFor ? encode("createAtomsFor", [account, atoms, assets]) : encode("createAtoms", [atoms, assets]);
      const r = await runDelegated(client, net, rec, agent, { target: mv, value, data }, { dryRun });
      return out({ ...strip(r), termIds: ids, creator: createFor || rec.path === "b3" ? account : rec.delegator, costEach: formatEther(cost) });
    }

    case "create-triples": {
      const rec = need("create");
      const triples = multiFlag("triple").map((t) => {
        const parts = t.split(",").map((x) => x.trim());
        if (parts.length !== 3 || !parts.every((p) => isHex(p) && p.length === 66)) fail("bad_argument", `--triple must be <subjectId>,<predicateId>,<objectId> (bytes32), got "${t}"`);
        return parts as [Hex, Hex, Hex];
      });
      if (!triples.length) fail("missing_argument", "--triple <s>,<p>,<o> (repeatable)");
      const cost = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "getTripleCost" });
      const extra = str(args, "deposit") ? parseTrust(str(args, "deposit")!, "--deposit") : 0n;
      const ids: Hex[] = [];
      for (const [s, p, o] of triples) {
        for (const t of [s, p, o])
          if (!(await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "isTermCreated", args: [t] })))
            fail("term_not_found", `term ${t} does not exist — create the atom first`);
        const id = await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "calculateTripleId", args: [s, p, o] });
        if (await client.readContract({ address: mv, abi: multiVaultAbi, functionName: "isTermCreated", args: [id] }))
          fail("triple_exists", `triple ${id} already exists — deposit into it instead`, { termId: id });
        ids.push(id);
      }
      const assets = triples.map(() => cost + extra);
      const value = assets.reduce((x, y) => x + y, 0n);
      await assertFunds(rec, value);
      const cols = [0, 1, 2].map((i) => triples.map((t) => t[i]!));
      const createFor = rec.summary.methods.some((m) => m.startsWith("createTriplesFor"));
      const data = createFor ? encode("createTriplesFor", [account, cols[0], cols[1], cols[2], assets]) : encode("createTriples", [cols[0], cols[1], cols[2], assets]);
      const r = await runDelegated(client, net, rec, agent, { target: mv, value, data }, { dryRun });
      return out({ ...strip(r), termIds: ids, creator: createFor || rec.path === "b3" ? account : rec.delegator, costEach: formatEther(cost) });
    }

    case "fund": {
      const budget = loadBudget(net.chainId, account) ?? fail("no_budget", `no ERC-7715 budget for ${account} on ${net.name} — the user can grant one from the setup page, or transfer TRUST manually`);
      const toArg = str(args, "to") ?? "smart-account";
      const positions = loadDelegation(net.chainId, account, "positions") ?? loadDelegation(net.chainId, account, "create");
      const to: Address =
        toArg === "agent" ? agent : toArg === "smart-account" ? (positions?.path === "b2" ? positions.delegator : fail("no_smart_account", "no B2 smart account on record for this account")) : fail("bad_argument", "--to smart-account|agent");
      if (budget.payees && !budget.payees.some((p) => p.toLowerCase() === to.toLowerCase())) fail("payee_not_allowed", `the 7715 budget only pays ${budget.payees.join(", ")}`);
      const amount = parseTrust(str(args, "amount") ?? fail("missing_argument", "--amount <TRUST>"), "--amount");
      await deployDependencies(budget.dependencies, dryRun);
      const call = { target: to, value: amount, data: "0x" as Hex };
      const sim = await simulateRedeem(client, agent, budget.context, call);
      if (sim) fail("simulation_failed", sim, { budget: "7715", to });
      if (dryRun) return out({ status: "simulated", chain: net.name, to, amount: fmt(amount) });
      const r = await sendRedeem(client, net, budget.context, call);
      if (r.status !== "success") fail("reverted", `transaction reverted: ${r.hash}`);
      return out({ status: "success", chain: net.name, tx: r.hash, explorer: `${net.explorer}/tx/${r.hash}`, to, amount: fmt(amount), source: "7715 budget" });
    }

    case "refill-gas": {
      const rec = need("gas");
      const amount = parseTrust(str(args, "amount") ?? fail("missing_argument", "--amount <TRUST>"), "--amount");
      const r = await runDelegated(client, net, rec, agent, { target: agent, value: amount, data: "0x" }, { dryRun });
      return out({ ...strip(r), to: agent, amount: fmt(amount) });
    }

    default:
      fail("bad_command", "commands: deposit | withdraw | create-atoms | create-triples | fund | refill-gas");
  }

  /** 7715 grants can require deploying the user's smart account first (counterfactual). */
  async function deployDependencies(deps: { factory: Address; factoryData: Hex }[], dry: boolean) {
    for (const d of deps) {
      if (dry) continue;
      const w = agentWalletClient(net).client;
      const hash = await w.sendTransaction({ account: w.account!, chain: net.chain, to: d.factory, data: d.factoryData });
      await client.waitForTransactionReceipt({ hash });
    }
  }
});

function encode(fn: string, args: unknown[]): Hex {
  return encodeFunctionDataSafe(fn, args);
}

import { encodeFunctionData } from "viem";
function encodeFunctionDataSafe(fn: string, args: unknown[]): Hex {
  return encodeFunctionData({ abi: multiVaultAbi, functionName: fn as any, args: args as any });
}

/** Drop the raw receipt from the printed result (logs are large); keep the essentials. */
function strip(r: any) {
  if (!r?.receipt) return r;
  const { receipt, ...rest } = r;
  return { ...rest, blockNumber: receipt.blockNumber?.toString(), logs: receipt.logs?.length ?? 0 };
}

void decodeEventLog;
void parseEventLogs;
