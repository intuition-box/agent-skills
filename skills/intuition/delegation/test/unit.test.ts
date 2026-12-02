import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { keccak256, parseEther, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  delegationDigest,
  delegationHash,
  delegationTypedDataJson,
  encodeExecution,
  fromJson,
  normalizeSignature,
  permissionContext,
  toJson,
  type Delegation,
} from "../src/core/delegation.js";
import { FRAMEWORK, NETWORKS, resolveNetwork } from "../src/core/networks.js";
import { POSITION_METHODS, buildScope, caveat } from "../src/core/scopes.js";
import { decodePermissionContext } from "../src/core/verify.js";
import { explainRevert } from "../src/core/errors.js";
import { describeDelegation } from "../src/core/describe.js";
import { ROOT } from "./harness.js";

const USER = "0x1111111111111111111111111111111111111111" as Address;
const AGENT = "0x2222222222222222222222222222222222222222" as Address;
const MV = NETWORKS.mainnet.multiVault;
const NOW = 1_800_000_000;

test("caveat terms follow the v1.3.0 enforcer formats", () => {
  assert.equal(caveat.pinFirstArg(USER).terms, ("0x" + "00".repeat(31) + "04" + "00".repeat(12) + USER.slice(2)).toLowerCase());
  assert.equal(caveat.totalValueCap(parseEther("5")).terms.length, 2 + 64);
  const ts = caveat.expiresAt(NOW).terms;
  assert.equal(ts.length, 2 + 64);
  assert.equal(BigInt("0x" + ts.slice(2, 34)), 0n, "validAfter unset");
  assert.equal(BigInt("0x" + ts.slice(34)), BigInt(NOW), "validBefore = expiry");
  assert.equal(caveat.periodicNative(1n, 7, NOW).terms.length, 2 + 96 * 2, "3 × uint256");
  assert.equal(caveat.allowedMethods(POSITION_METHODS).terms.length, 2 + 8 * POSITION_METHODS.length);
  assert.equal(caveat.exactCalldata("0x").terms, "0x");
});

test("every MultiVault scope pins the user and never uses an unbounded ValueLte", () => {
  for (const path of ["b2", "b3"] as const) {
    const pos = buildScope("positions", path, { account: USER, multiVault: MV, capWei: null, expiresAt: null, now: NOW });
    assert.ok(pos.caveats.some((c) => c.enforcer === FRAMEWORK.enforcers.allowedCalldata), `${path} positions pins receiver`);
    assert.ok(!pos.caveats.some((c) => c.enforcer === FRAMEWORK.enforcers.valueLte));
  }
  const b2for = buildScope("create", "b2", { account: USER, multiVault: MV, capWei: 1n, expiresAt: null, createFor: true, now: NOW });
  assert.ok(b2for.caveats.some((c) => c.enforcer === FRAMEWORK.enforcers.allowedCalldata), "B2 createFor pins creator");
  assert.deepEqual(b2for.summary.methods.map((m) => m.split("(")[0]), ["createAtomsFor", "createTriplesFor"]);
  const b2plain = buildScope("create", "b2", { account: USER, multiVault: MV, capWei: 1n, expiresAt: null, createFor: false, now: NOW });
  assert.deepEqual(b2plain.summary.methods.map((m) => m.split("(")[0]), ["createAtoms", "createTriples"]);
});

test("scope options are validated", () => {
  assert.throws(() => buildScope("positions", "b3", { account: USER, multiVault: MV, capWei: 0n, expiresAt: null, now: NOW }), /cap must be > 0/);
  assert.throws(() => buildScope("positions", "b3", { account: USER, multiVault: MV, capWei: null, expiresAt: NOW - 1, now: NOW }), /future/);
  assert.throws(() => buildScope("gas", "b2", { account: USER, multiVault: MV, capWei: null, expiresAt: null, agent: AGENT, gasPeriodAmountWei: 1n, gasPeriodSeconds: 1, now: NOW }), /only for your-own-wallet setups/);
  const gas = buildScope("gas", "b3", { account: USER, multiVault: MV, capWei: null, expiresAt: NOW + 10, agent: AGENT, gasPeriodAmountWei: parseEther("1"), gasPeriodSeconds: 604800, now: NOW });
  assert.equal(gas.caveats[0]!.enforcer, FRAMEWORK.enforcers.allowedTargets);
  assert.ok(gas.caveats[0]!.terms.toLowerCase().endsWith(AGENT.slice(2)), "gas only to the agent");
});

test("typed-data JSON signs to the same digest the contract checks", async () => {
  const signer = privateKeyToAccount("0x" + "11".repeat(32) as `0x${string}`);
  const { caveats } = buildScope("positions", "b3", { account: signer.address, multiVault: MV, capWei: parseEther("3"), expiresAt: NOW + 100, now: NOW });
  const d: Delegation = { delegate: AGENT, delegator: signer.address, authority: FRAMEWORK.rootAuthority, caveats, salt: 2n ** 200n + 7n, signature: "0x" };
  const doc = JSON.parse(delegationTypedDataJson(d, 1155));
  assert.equal(doc.message.salt, toHex(d.salt, { size: 32 }), "salt above u128 is hex for OWS");
  assert.equal(doc.types.Caveat.length, 2, "args is not part of the signed Caveat type");
  d.signature = await signer.signTypedData({ domain: { ...doc.domain }, types: { Delegation: doc.types.Delegation, Caveat: doc.types.Caveat }, primaryType: "Delegation", message: { ...doc.message, salt: d.salt } });
  assert.notEqual(delegationDigest(d, 1155), delegationDigest(d, 13579), "digest is chain-bound");
  assert.equal(delegationHash(d), delegationHash(fromJson(toJson(d))), "JSON round-trip keeps the hash");
  const [decoded] = decodePermissionContext(permissionContext([d]));
  assert.equal(decoded!.delegator, d.delegator);
  assert.equal(decoded!.salt, d.salt);
});

test("signature normalisation and execution encoding", () => {
  const rs = "ab".repeat(64);
  assert.equal(normalizeSignature(rs, 1), `0x${rs}1c`);
  assert.equal(normalizeSignature(`0x${rs}00`), `0x${rs}1b`);
  assert.throws(() => normalizeSignature("0x1234"));
  assert.equal(encodeExecution(AGENT, 1n, "0x").length, 2 + (20 + 32) * 2);
});

test("network resolution defaults to mainnet", () => {
  const saved = process.env.INTUITION_CHAIN;
  delete process.env.INTUITION_CHAIN;
  assert.equal(resolveNetwork(undefined).chainId, 1155);
  assert.equal(resolveNetwork("testnet").chainId, 13579);
  assert.throws(() => resolveNetwork("sepolia"));
  if (saved) process.env.INTUITION_CHAIN = saved;
});

test("revert reasons are decoded", () => {
  const sel = keccak256(toHex("MultiVault_SenderNotApproved()")).slice(0, 10) as `0x${string}`;
  assert.match(explainRevert(sel, "x"), /SenderNotApproved — smart-account setup/);
  assert.equal(explainRevert("0x", "fallback"), "fallback");
});

const host = (env: Record<string, string>) => {
  const clean: Record<string, string> = { PATH: process.env.PATH!, HOME: process.env.HOME!, INTUITION_DELEGATION_DEV: "1" };
  const r = spawnSync(process.execPath, [join(ROOT, "run.mjs"), "detect-host"], { env: { ...clean, ...env }, encoding: "utf8" });
  return JSON.parse(r.stdout.trim().split("\n").pop()!);
};

test("detect-host recommends but never hides a path", () => {
  const cli = host({ CLAUDE_CODE_ENTRYPOINT: "cli", TERM_PROGRAM: "iTerm.app" });
  assert.equal(cli.host, "local-terminal");
  assert.equal(cli.recommended, "b3");
  assert.equal(cli.options.length, 3);
  const desktop = host({ CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
  assert.equal(desktop.recommended, "b2");
  const remote = host({ CLAUDE_CODE_ENTRYPOINT: "remote" });
  assert.equal(remote.recommended, "b1");
  assert.equal(remote.options.length, 3, "remote still lists B2 and B3");
  const b3 = remote.options.find((o: any) => o.path === "b3");
  assert.equal(b3.worksHere, false);
  assert.match(b3.howToMeet, /machine you control/);
});

test("the pre-signing description is decoded from the caveats and flags anything unsafe", () => {
  const ctx = { account: USER, agent: AGENT, multiVault: MV };
  const mk = (caveats: any[]): Delegation => ({ delegate: AGENT, delegator: USER, authority: FRAMEWORK.rootAuthority, caveats, salt: 1n, signature: "0x" });
  const pos = buildScope("positions", "b3", { account: USER, multiVault: MV, capWei: parseEther("5"), expiresAt: NOW + 86400, now: NOW });
  const ok = describeDelegation(mk(pos.caveats), ctx);
  assert.deepEqual(ok.problems, []);
  assert.ok(ok.lines.some((l) => /only go to YOUR wallet/.test(l)));
  assert.ok(ok.lines.some((l) => /at most 5 TRUST/.test(l)));
  const gas = buildScope("gas", "b3", { account: USER, multiVault: MV, capWei: null, expiresAt: null, agent: AGENT, gasPeriodAmountWei: parseEther("1"), gasPeriodSeconds: 604800, now: NOW });
  assert.deepEqual(describeDelegation(mk(gas.caveats), ctx).problems, []);
  // unsafe variants
  const noPin = pos.caveats.filter((c) => c.enforcer !== FRAMEWORK.enforcers.allowedCalldata);
  assert.match(describeDelegation(mk(noPin), ctx).problems.join(), /NOT locked to your wallet/);
  const pinOther = buildScope("positions", "b3", { account: AGENT, multiVault: MV, capWei: null, expiresAt: null, now: NOW }).caveats;
  assert.match(describeDelegation(mk(pinOther), ctx).problems.join(), /not your wallet/);
  assert.match(describeDelegation(mk([]), ctx).problems.join(), /NO restrictions/);
  assert.match(describeDelegation(mk([caveat.allowedTargets([USER])]), ctx).problems.join(), /lets the agent call or pay/);
  assert.match(describeDelegation({ ...mk(pos.caveats), delegate: USER }, ctx).problems.join(), /not to the agent/);
});

test("spending-limit presets are clean amounts that cover what they promise", async () => {
  const { presets, customOptions, explainCreate } = await import("../src/core/presets.js");
  const mainnet = { atom: parseEther("0.100000000001"), claim: parseEther("0.100000000002"), minDeposit: parseEther("0.01"), typicalStake: parseEther("0.5") };
  const [monthly, quick, unlimited] = presets(mainnet);
  assert.equal(monthly!.capCreateWei, parseEther("10"));
  assert.equal(monthly!.capPositionsWei, parseEther("25"));
  assert.equal(monthly!.expiryDays, 30);
  assert.ok(quick!.capCreateWei! >= 5n * mainnet.claim + 10n * mainnet.atom, "quick test really covers 5 claims + 10 atoms");
  assert.equal(quick!.expiryDays, 7);
  assert.equal(unlimited!.capCreateWei, null);
  assert.match(monthly!.description, /about 100 atoms or claims/);
  assert.match(explainCreate(parseEther("2"), mainnet), /about 20 atoms or claims/);
  assert.deepEqual(customOptions(mainnet).create.map((o) => o.trust), ["0.5", "2", "10"]);
});
