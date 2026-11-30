/**
 * B2 setup — serves a local page where the user, with MetaMask, creates a smart account, approves it on
 * the MultiVault, signs scoped delegations to the agent, funds the smart account and the agent (ERC-7715
 * recurring budget recommended, manual transfers possible), and later revokes / exits.
 *
 *   node <skill>/delegation/run.mjs setup-server [--chain mainnet] [--port 0] [--no-open]
 *
 * Security: binds 127.0.0.1 only; every API call needs the one-time token from the printed URL
 * (#fragment, never sent in requests' URLs); Host and Origin are checked (DNS rebinding); strict CSP;
 * the page gets all addresses from this server; the server re-derives the expected caveats and
 * verifies the signature on-chain before saving anything the page submits.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { build } from "esbuild";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { deleGatorAbi } from "../core/abi.js";
import { accountKind, assertDomain, publicClient, supportsCreateFor } from "../core/client.js";
import { bool, fail, log, main, out, parseArgs, str } from "../core/cli.js";
import { delegationHash, fromJson, permissionContext, toJson, type DelegationJson } from "../core/delegation.js";
import { FRAMEWORK, resolveNetwork } from "../core/networks.js";
import { DEFAULTS, buildScope, type ScopeName } from "../core/scopes.js";
import { listRecords, loadAgentConfig, loadBudget, loadDelegation, saveBudget, saveDelegation, type BudgetRecord, type DelegationRecord } from "../core/store.js";
import { checkSignedDelegation, decodePermissionContext } from "../core/verify.js";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web");

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(str(args, "chain"));
  const client = publicClient(net);
  const agentCfg = loadAgentConfig() ?? fail("no_agent", "run provision-agent first");
  const agent = agentCfg.address;
  await assertDomain(client, net);
  const createFor = await supportsCreateFor(client, net);
  const token = randomBytes(24).toString("hex");

  const bundle = await build({
    entryPoints: [join(WEB, "app.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: false,
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const appJs = bundle.outputFiles[0]!.text;
  const html = readFileSync(join(WEB, "index.html"), "utf8");
  const css = readFileSync(join(WEB, "styles.css"), "utf8");
  const saved: string[] = [];

  let port = Number(str(args, "port") ?? 0);
  const allowedHosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];

  const send = (res: ServerResponse, status: number, body: string | object, type = "application/json") => {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    res.end(typeof body === "string" ? body : JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  };

  const readBody = (req: IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (c) => {
        data += c;
        if (data.length > 200_000) reject(new Error("body too large"));
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(data || "{}"));
        } catch (e) {
          reject(e);
        }
      });
    });

  const addr = (v: unknown, label: string): Address => {
    if (typeof v !== "string" || !isAddress(v)) throw new Error(`${label} must be an address`);
    return getAddress(v);
  };

  /** Verify + store a delegation signed in the page by the smart account's owner. */
  async function acceptDelegation(body: any) {
    const scope = body.scope as ScopeName;
    if (scope !== "positions" && scope !== "create") throw new Error("scope must be positions or create");
    const account = addr(body.account, "account");
    const smartAccount = addr(body.smartAccount, "smartAccount");
    const d = fromJson(body.delegation as DelegationJson);
    if (getAddress(d.delegate) !== agent) throw new Error("delegate must be this agent");
    if (getAddress(d.delegator) !== smartAccount) throw new Error("delegator must be the smart account");
    if (d.authority.toLowerCase() !== FRAMEWORK.rootAuthority) throw new Error("only root delegations");
    if ((await accountKind(client, smartAccount)) !== "hybrid") throw new Error("smart account is not a deployed Hybrid DeleGator");
    const owner = await client.readContract({ address: smartAccount, abi: deleGatorAbi, functionName: "owner" });
    if (getAddress(owner) !== account) throw new Error(`smart account owner is ${owner}, not ${account}`);

    const capWei = body.capWei === null ? null : BigInt(body.capWei);
    const expiresAt = body.expiresAt === null ? null : Number(body.expiresAt);
    const chainNow = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
    const expected = buildScope(scope, "b2", { account, multiVault: net.multiVault, capWei, expiresAt, createFor, now: chainNow });
    const norm = (cs: { enforcer: string; terms: string }[]) => JSON.stringify(cs.map((c) => [c.enforcer.toLowerCase(), c.terms.toLowerCase()]));
    if (norm(expected.caveats) !== norm(d.caveats)) throw new Error("caveats do not match the requested scope — refusing to store");
    if (d.caveats.some((c) => c.args !== "0x")) throw new Error("caveat args must be empty");

    const v = await checkSignedDelegation(client, net, d);
    if (!v.hashMatchesChain) throw new Error("struct hash mismatch with DelegationManager");
    if (!v.erc1271Ok) throw new Error("smart account rejected the signature (signed by the wrong key or chain?)");
    if (v.disabled) throw new Error("this delegation is already revoked");

    const rec: DelegationRecord = {
      version: 1,
      kind: "delegation",
      path: "b2",
      scope,
      chainId: net.chainId,
      account,
      delegator: smartAccount,
      owner: account,
      delegate: agent,
      delegationManager: FRAMEWORK.delegationManager,
      delegationHash: delegationHash(d),
      permissionContext: permissionContext([d]),
      summary: expected.summary,
      delegation: toJson(d),
      createdAt: new Date().toISOString(),
    };
    const p = saveDelegation(rec);
    saved.push(p);
    log(`saved ${scope} delegation → ${p}`);
    return { saved: scope, hash: rec.delegationHash };
  }

  /** Store an ERC-7715 grant (MetaMask response) after structural checks. */
  async function acceptBudget(body: any) {
    const account = addr(body.account, "account");
    const r = body.response;
    if (!r || typeof r.context !== "string" || !isHex(r.context)) throw new Error("missing permission context");
    const chainId = typeof r.chainId === "string" ? Number(BigInt(r.chainId)) : Number(r.chainId);
    if (chainId !== net.chainId) throw new Error(`permission is for chain ${chainId}`);
    if (getAddress(r.to) !== agent) throw new Error("permission must be granted to the agent");
    const p = r.permission ?? {};
    if (p.type !== "native-token-periodic") throw new Error("expected a native-token-periodic permission");
    const chain = decodePermissionContext(r.context as Hex);
    if (!chain.length || getAddress(chain[0]!.delegate) !== agent) throw new Error("permission context is not delegated to the agent");
    if (getAddress(chain[chain.length - 1]!.delegator) !== account) throw new Error("permission root is not the connected account");
    const rules: any[] = Array.isArray(r.rules) ? r.rules : [];
    const payees = rules.find((x) => x?.type === "payee")?.data?.addresses ?? null;
    const expiry = rules.find((x) => x?.type === "expiry")?.data?.timestamp ?? null;
    const rec: BudgetRecord = {
      version: 1,
      kind: "budget-7715",
      chainId: net.chainId,
      account,
      to: agent,
      permissionType: p.type,
      periodAmountWei: BigInt(p.data.periodAmount).toString(),
      periodSeconds: Number(p.data.periodDuration),
      startTime: p.data.startTime ? Number(p.data.startTime) : null,
      expiry: expiry === null ? null : Number(expiry),
      payees: payees ? payees.map((a: string) => getAddress(a)) : null,
      context: r.context,
      delegationManager: r.delegationManager ? getAddress(r.delegationManager) : FRAMEWORK.delegationManager,
      dependencies: Array.isArray(r.dependencies) ? r.dependencies : [],
      createdAt: new Date().toISOString(),
    };
    if (rec.delegationManager !== FRAMEWORK.delegationManager) throw new Error(`unexpected DelegationManager ${rec.delegationManager}`);
    const path = saveBudget(rec);
    saved.push(path);
    log(`saved 7715 budget → ${path}`);
    return { saved: "budget-7715" };
  }

  const server = createServer(async (req, res) => {
    try {
      if (!allowedHosts().includes(req.headers.host ?? "")) return send(res, 421, { error: "bad host" });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, html, "text/html; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/app.js") return send(res, 200, appJs, "text/javascript; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/styles.css") return send(res, 200, css, "text/css; charset=utf-8");
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
      if (req.headers["x-setup-token"] !== token) return send(res, 403, { error: "bad token" });
      if (req.method === "POST" && req.headers.origin && !allowedHosts().some((h) => req.headers.origin === `http://${h}`))
        return send(res, 403, { error: "bad origin" });

      if (req.method === "GET" && url.pathname === "/api/config")
        return send(res, 200, {
          chain: { name: net.name, chainId: net.chainId, rpc: net.rpc, explorer: net.explorer, symbol: net.chain.nativeCurrency.symbol, label: net.chain.name },
          multiVault: net.multiVault,
          agent,
          framework: FRAMEWORK,
          createFor,
          defaults: DEFAULTS,
        });
      if (req.method === "GET" && url.pathname === "/api/state") {
        const account = addr(url.searchParams.get("account"), "account");
        const recs = (["positions", "create"] as const).map((s) => loadDelegation(net.chainId, account, s)).filter(Boolean);
        return send(res, 200, { delegations: recs, budget: loadBudget(net.chainId, account), files: listRecords(net.chainId, account) });
      }
      if (req.method === "POST" && url.pathname === "/api/delegation") return send(res, 200, await acceptDelegation(await readBody(req)));
      if (req.method === "POST" && url.pathname === "/api/budget") return send(res, 200, await acceptBudget(await readBody(req)));
      if (req.method === "POST" && url.pathname === "/api/done") {
        send(res, 200, { ok: true });
        return finish();
      }
      return send(res, 404, { error: "not found" });
    } catch (e: any) {
      return send(res, 400, { error: e?.shortMessage ?? e?.message ?? String(e) });
    }
  });

  function finish() {
    server.close();
    out({ status: "ok", chain: net.name, path: "b2", saved, next: "run `status` to see what the agent can do now" });
    setTimeout(() => process.exit(0), 50);
  }

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  port = (server.address() as any).port;
  const pageUrl = `http://127.0.0.1:${port}/#t=${token}`;
  log(`\nB2 setup page for Intuition ${net.name}: ${pageUrl}\nOpen it in the browser where MetaMask is installed. Stop with Ctrl-C when done.\n`);
  out({ status: "listening", chain: net.name, url: pageUrl, agent, createForSupported: createFor });
  if (!bool(args, "no-open")) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    try {
      spawn(opener, [pageUrl], { stdio: "ignore", detached: true }).unref();
    } catch {}
  }
  process.on("SIGINT", finish);
  process.on("SIGTERM", finish);
  await new Promise(() => {});
});
