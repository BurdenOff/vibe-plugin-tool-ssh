/**
 * Shared ssh2 connection config builder.
 *
 * Ensures EVERY ssh2 Client.connect() call across execute, test, port-forward,
 * remote-terminal, remote-agent-install, and ssh-config-scan applies the same
 * host key verification policy (BOFF-17637).
 */
import type { ConnectConfig } from "ssh2";

import type { SSHConnection } from "../types.js";
import {
  createHostVerifier,
  type HostVerifierOptions,
} from "./host-verifier.js";
import { readPrivateKeyFile } from "./ssh-errors.js";

export async function buildVerifiedConnectConfig(
  conn: SSHConnection,
  /**
   * `onReject` hears why a server key was refused, for a plain message
   * (see `describeSshError`).
   */
  extra?: Partial<
    Omit<HostVerifierOptions, "host" | "port" | "hostKeyFingerprint">
  >,
): Promise<ConnectConfig> {
  const cfg: ConnectConfig = {
    host: conn.host,
    port: conn.port,
    username: conn.username,
    hostVerifier: createHostVerifier({
      host: conn.host,
      port: conn.port,
      hostKeyFingerprint: conn.hostKeyFingerprint,
      knownHostsPath: extra?.knownHostsPath,
      approveFirstUse: extra?.approveFirstUse,
      onReject: extra?.onReject,
    }),
  };

  if (conn.privateKeyPath) {
    // A missing or unreadable key file says which file, on which machine,
    // and what to do (BOFF-36198), instead of a raw ENOENT.
    cfg.privateKey = await readPrivateKeyFile(conn.privateKeyPath);
  } else if (conn.password) {
    cfg.password = conn.password;
  }

  return cfg;
}
