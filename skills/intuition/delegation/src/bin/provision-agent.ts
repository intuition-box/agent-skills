/**
 * Create (or reuse) the agent's own OWS wallet. It is the `delegate` of every delegation and pays gas.
 * The agent key never leaves the OWS vault.
 *
 *   node delegation/run.mjs provision-agent [--name intuition-agent]
 */
import { formatEther } from "viem";
import { main, out, parseArgs, str } from "../core/cli.js";
import { publicClient } from "../core/client.js";
import { NETWORKS } from "../core/networks.js";
import { DEFAULT_AGENT_WALLET, createWallet, evmAddress, walletExists } from "../core/ows.js";
import { loadAgentConfig, saveAgentConfig } from "../core/store.js";

main(async () => {
  const args = parseArgs();
  const name = str(args, "name") ?? process.env.INTUITION_AGENT_WALLET ?? loadAgentConfig()?.owsWallet ?? DEFAULT_AGENT_WALLET;
  const created = !walletExists(name);
  const address = created ? createWallet(name, process.env.INTUITION_AGENT_PASSPHRASE) : evmAddress(name);
  saveAgentConfig({ owsWallet: name, address });

  const balances: Record<string, string> = {};
  for (const net of Object.values(NETWORKS)) {
    try {
      balances[net.name] = formatEther(await publicClient(net).getBalance({ address }));
    } catch {
      balances[net.name] = "unavailable";
    }
  }
  out({
    status: "ok",
    created,
    owsWallet: name,
    agent: address,
    balances,
    next: "the agent needs a little TRUST for gas on the chosen chain (≈0.1 is plenty to start); a recurring gas refill or a MetaMask budget can keep it topped up",
  });
});
