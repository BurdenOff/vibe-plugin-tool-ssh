/**
 * Shell commands the remote agent installer runs on a target over SSH
 * (BOFF-33901).
 *
 * The installer used to install a package that does not exist
 * (`@vibecontrols/vibecontrols-agent`), ran `vibe setup --non-interactive`
 * (an option the agent never had; `vibe setup` now sets a machine up as a
 * FluidGrids desktop robot), started the agent with a `PORT` variable that
 * `vibe start` ignores, and read the API key and tunnel URL from endpoints
 * that no longer return them. These builders follow the current agent CLI:
 *
 *   install  `bun install -g @vibecontrols/agent@latest`
 *   start    `vibe start -p <port> -y --plain --no-wait`
 *   key      `vibe key show --json --show-secret`
 *   url      `vibe url --json --agent-url http://127.0.0.1:<port>`
 *
 * Every dynamic value is validated and single-quoted, so nothing from the
 * request reaches the remote shell unescaped.
 */

/** The published agent package (the same one the website installer uses). */
export const AGENT_PACKAGE = "@vibecontrols/agent";

/** Common PATH setup prepended to all remote commands after Bun is installed. */
export const REMOTE_PATH =
  'export BUN_INSTALL="$HOME/.bun" && export PATH="$BUN_INSTALL/bin:$HOME/.local/bin:$PATH"';

/** Where `vibe start` writes its output on the target. */
export const REMOTE_START_LOG = "$HOME/.vibecontrols/remote-install-start.log";

/** Quote a value for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Check a registry URL before it reaches the remote shell: http(s) only, no
 * credentials in the URL, no whitespace or control characters.
 */
export function validateRegistryUrl(raw: string): string {
  const value = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid package registry URL: ${value}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `The package registry must be an http(s) URL, got ${parsed.protocol}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "The package registry URL must not contain credentials; configure them in the target's .npmrc instead",
    );
  }
  // eslint's no-control-regex flags a literal range, so test the code points.
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) {
      throw new Error("The package registry URL contains whitespace");
    }
  }
  return value;
}

/** Check an agent port: a whole number from 1024 to 65535. */
export function validateAgentPort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(
      `Agent port must be a whole number from 1024 to 65535, got ${String(port)}`,
    );
  }
  return port;
}

/** Install (or upgrade to) the latest published agent from the registry. */
export function buildAgentInstallCommand(registryUrl: string): string {
  const registry = validateRegistryUrl(registryUrl);
  return (
    `${REMOTE_PATH} && ` +
    `npm_config_registry=${shellQuote(registry)} ` +
    `bun install -g ${AGENT_PACKAGE}@latest --no-cache`
  );
}

/** Print the installed agent's version (the "configure" step's check). */
export function buildAgentVersionCommand(): string {
  return `${REMOTE_PATH} && vibe --version`;
}

/**
 * Start the agent daemon on the given port. `-y` accepts the first-run
 * install consent (no TTY on an SSH exec channel), `--no-wait` returns once
 * the daemon is spawned (the installer checks health itself), and stdin and
 * output are detached so the daemon never holds the SSH channel open.
 */
export function buildAgentStartCommand(port: number): string {
  const safePort = validateAgentPort(port);
  return (
    `${REMOTE_PATH} && mkdir -p "$HOME/.vibecontrols" && ` +
    `vibe start -p ${safePort} -y --plain --no-wait ` +
    `</dev/null >"${REMOTE_START_LOG}" 2>&1`
  );
}

/** Read the last lines of the start log, for a failure message. */
export function buildStartLogTailCommand(): string {
  return `tail -n 20 "${REMOTE_START_LOG}" 2>/dev/null`;
}

/** Check the agent's unauthenticated health endpoint on the target. */
export function buildAgentHealthCommand(port: number): string {
  const safePort = validateAgentPort(port);
  return `curl -sf http://127.0.0.1:${safePort}/health`;
}

/** Read the agent's public identity (hostname, platform, architecture). */
export function buildAgentIdentityCommand(port: number): string {
  const safePort = validateAgentPort(port);
  return `curl -sf http://127.0.0.1:${safePort}/api/agent/identity`;
}

/**
 * Read the new agent's API key with the agent's own CLI, which reads it from
 * the local key store; the key never appears in a command line.
 */
export function buildAgentKeyCommand(): string {
  return `${REMOTE_PATH} && vibe key show --json --show-secret`;
}

/** Read the agent's tunnel URL through its own CLI (which sends the key). */
export function buildAgentUrlCommand(port: number): string {
  const safePort = validateAgentPort(port);
  return (
    `${REMOTE_PATH} && ` +
    `vibe url --json --agent-url ${shellQuote(`http://127.0.0.1:${safePort}`)}`
  );
}

/** The agent's public identity, from `GET /api/agent/identity`. */
export interface AgentIdentity {
  hostname?: string;
  platform?: string;
  architecture?: string;
  agentVersion?: string;
}

function asRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Parse `GET /api/agent/identity` (older agents answered `arch`). */
export function parseAgentIdentity(raw: string): AgentIdentity {
  const body = asRecord(raw);
  if (!body) return {};
  return {
    hostname: str(body.hostname),
    platform: str(body.platform),
    architecture: str(body.architecture) ?? str(body.arch),
    agentVersion: str(body.agentVersion),
  };
}

/** Parse `vibe key show --json --show-secret`; a redacted key is no key. */
export function parseAgentKey(raw: string): string | undefined {
  const body = asRecord(raw);
  const key = body ? str(body.apiKey) : undefined;
  if (!key || key === "[redacted]") return undefined;
  return key;
}

/** What `vibe url --json` says about the tunnel. */
export interface AgentUrlState {
  tunnelUrl?: string;
  /** `disabled` or `failed` when there is no tunnel and none is coming. */
  status?: string;
  tunnelError?: string;
}

/** Parse `vibe url --json`. */
export function parseAgentUrl(raw: string): AgentUrlState {
  const body = asRecord(raw);
  if (!body) return {};
  const tunnelUrl = str(body.tunnelUrl);
  return {
    tunnelUrl:
      tunnelUrl && /^https:\/\//.test(tunnelUrl) ? tunnelUrl : undefined,
    status: str(body.status),
    tunnelError: str(body.tunnelError),
  };
}

/** Parse `vibe --version` (the version is the last word of the first line). */
export function parseAgentVersion(raw: string): string | undefined {
  const first = raw.trim().split("\n")[0]?.trim() ?? "";
  const match = /(\d{4}\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?)\s*$/.exec(first);
  return match?.[1] ?? (first || undefined);
}
