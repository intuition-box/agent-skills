/**
 * B3 helper: is the user's key imported in OWS under this name, and does it match the address they gave?
 * Used after the user's `ows wallet import` (expect present + matching) and after `ows wallet delete`
 * (expect absent). Reads only the public wallet info; never the key.
 *
 *   node delegation/run.mjs wallet-check --wallet intuition-signing [--address 0x…]
 */
import { getAddress, isAddress } from "viem";
import { fail, main, out, parseArgs, str } from "../core/cli.js";
import { evmAddress, walletExists } from "../core/ows.js";
import { loadAgentConfig } from "../core/store.js";

main(async () => {
  const args = parseArgs();
  const name = str(args, "wallet") ?? fail("missing_argument", "--wallet <name>");
  if (!walletExists(name)) return out({ status: "ok", wallet: name, present: false });
  const address = evmAddress(name);
  const expected = str(args, "address");
  if (expected && !isAddress(expected)) fail("bad_argument", "--address must be an address");
  const agent = loadAgentConfig()?.address;
  out({
    status: "ok",
    wallet: name,
    present: true,
    address,
    ...(expected ? { matches: getAddress(expected) === address } : {}),
    ...(agent && agent.toLowerCase() === address.toLowerCase() ? { warning: "this is the agent's own wallet, not the user's" } : {}),
  });
});
