/**
 * Where is the agent running? Picks the *recommended* path; never hides one.
 * Signals are hints (env var names are product details that can change) — the user always decides.
 *
 *   node delegation/run.mjs detect-host
 */
import { main, out } from "../core/cli.js";

type HostClass = "local-terminal" | "local-gui" | "remote" | "unknown-local";

const env = process.env;
const entry = env.CLAUDE_CODE_ENTRYPOINT ?? "";

const signals: Record<string, string | boolean> = {};
for (const k of [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_REMOTE",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "AI_AGENT",
  "TERM_PROGRAM",
  "CODESPACES",
  "GITPOD_WORKSPACE_ID",
  "CI",
  "SSH_CONNECTION",
  "CURSOR_TRACE_ID",
  "VSCODE_PID",
])
  if (env[k]) signals[k] = k.includes("SSH") ? true : env[k]!;
signals.stdinIsTty = Boolean(process.stdin.isTTY);
signals.platform = process.platform;

function classify(): { host: HostClass; why: string } {
  const remoteEntrypoints = ["remote", "claude-code-github-action"];
  if (env.CLAUDE_CODE_REMOTE === "true" || remoteEntrypoints.includes(entry))
    return { host: "remote", why: `Claude Code entrypoint "${entry || "remote"}" runs on a remote machine` };
  if (env.CODESPACES || env.GITPOD_WORKSPACE_ID || env.CI) return { host: "remote", why: "cloud workspace / CI environment" };
  if (env.SSH_CONNECTION) return { host: "remote", why: "running over SSH — the machine is not the one in front of the user" };
  if (["claude-desktop", "local-agent", "claude-vscode", "claude-in-chrome"].includes(entry) || env.CLAUDE_CODE_DESKTOP_APP_VERSION)
    return { host: "local-gui", why: `Claude Code entrypoint "${entry || "desktop"}" (app / IDE)` };
  if (env.CURSOR_TRACE_ID || (env.VSCODE_PID && !env.TERM_PROGRAM)) return { host: "local-gui", why: "IDE-hosted agent" };
  if (entry === "cli" || env.TERM_PROGRAM) return { host: "local-terminal", why: `terminal (${env.TERM_PROGRAM ?? entry})` };
  return { host: "unknown-local", why: "no strong signal — assume a local machine and ask" };
}

const { host, why } = classify();

const B1 = {
  path: "b1", // internal id — never show it to the user; use the label
  label: "I sign each transaction myself",
  requirement: "a wallet that can sign the prepared transaction (any)",
  worksHere: true,
};
const B2 = {
  path: "b2",
  label: "Let the agent act for me, with a smart account set up in my browser with MetaMask (no terminal)",
  requirement: "MetaMask in a browser on the same computer the agent runs on (the setup page is served on localhost)",
  worksHere: host !== "remote",
  howToMeet: host === "remote" ? "run the agent on your own computer (e.g. Claude Code or the desktop app with a local folder), then set up from there" : undefined,
};
const B3 = {
  path: "b3",
  label: "Let the agent act for me, from my own wallet, set up with OWS (a few terminal commands)",
  requirement:
    "a terminal on the computer the agent runs on, to import your private key into OWS yourself (never typed in the chat; deleted right after)",
  worksHere: host !== "remote",
  howToMeet:
    host === "remote"
      ? "only from a machine you control — importing your key here would put it on a remote server. Run the agent locally first."
      : host === "local-gui"
        ? "open a terminal app on this computer; the agent gives you two short commands to paste (import your key into OWS, then delete it)"
        : undefined,
};

const recommended = host === "local-terminal" ? "b3" : host === "local-gui" || host === "unknown-local" ? "b2" : "b1";

main(async () => {
  out({
    status: "ok",
    host,
    why,
    recommended,
    // Every option is always presented, by its `label` — `path` / `recommended` are internal ids, never shown.
    // `worksHere: false` means: explain `requirement` + `howToMeet`, and offer signing each transaction meanwhile.
    options: [B1, B2, B3],
    signals,
  });
});
