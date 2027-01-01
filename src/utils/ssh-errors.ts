/**
 * Plain-language SSH failures (BOFF-36198).
 *
 * Install Agent from a Windows agent with a key file that did not exist
 * failed with the raw `ENOENT: no such file or directory, open
 * C:\Users\...\.ssh\id_ed25519`: no word about which machine, which file or
 * what to do. Every failure before and during the SSH handshake now names
 * the cause and the next step: a missing, unreadable or passphrase-protected
 * key file, a refused or unreachable host, an unknown or changed host key and
 * a refused sign-in.
 *
 * The messages name paths, hosts, ports, user names and host key
 * fingerprints, which the person who set up the target already knows. They
 * never contain key material or passwords.
 */
import { hostname } from "node:os";

import type { SSHConnection } from "../types.js";
import { expandPath } from "./expand-path.js";

/** Why the host key verifier refused a server (see `createHostVerifier`). */
export type HostKeyRejectionReason =
  | "pinned-mismatch"
  | "revoked"
  | "changed"
  | "unknown"
  | "known-hosts-unreadable"
  | "known-hosts-unwritable";

export interface HostKeyRejection {
  reason: HostKeyRejectionReason;
  /** The server key's `SHA256:<base64>` fingerprint. */
  fingerprint: string;
  /** The `known_hosts` file that was checked. */
  knownHostsPath: string;
  /** The `known_hosts` host token (`host` or `[host]:port`). */
  target: string;
}

/** The part of a connection the messages need. */
export type SshTarget = Pick<
  SSHConnection,
  "host" | "port" | "username" | "privateKeyPath"
>;

/** A key file problem found before connecting; its message is final. */
export class SshKeyFileError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SshKeyFileError";
    this.code = code;
  }
}

/** The machine the agent runs on, as the person will recognise it. */
function thisMachine(): string {
  const name = hostname();
  return name ? `this agent's machine (${name})` : "this agent's machine";
}

function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

function errorLevel(err: unknown): string {
  if (err && typeof err === "object" && "level" in err) {
    const level = (err as { level: unknown }).level;
    if (typeof level === "string") return level;
  }
  return "";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function newKeyHint(): string {
  return "create one with `ssh-keygen -t ed25519` and add its public key (the .pub file) to ~/.ssh/authorized_keys of the user on the target";
}

/**
 * The message for a key file that cannot be read, or null when the error is
 * not about reading the file.
 */
export function describeKeyFileError(
  err: unknown,
  keyPath: string,
): string | null {
  const where = thisMachine();
  switch (errorCode(err)) {
    case "ENOENT":
      return `The private key file ${keyPath} does not exist on ${where}. Correct the key path of this target, or ${newKeyHint()}.`;
    case "EACCES":
    case "EPERM":
      return `The private key file ${keyPath} on ${where} cannot be read by the user the agent runs as (permission denied). Give that user read access to the file, or use a key it owns.`;
    case "EISDIR":
      return `The private key path ${keyPath} on ${where} is a folder, not a key file. Point the target at the key file itself, for example ~/.ssh/id_ed25519.`;
    case "ENOTDIR":
    case "ENAMETOOLONG":
    case "EINVAL":
      return `The private key path ${keyPath} is not a valid file path on ${where}. Correct the key path of this target.`;
    default:
      return null;
  }
}

/** Read a target's private key, with a plain message when that fails. */
export async function readPrivateKeyFile(rawPath: string): Promise<Buffer> {
  const keyPath = expandPath(rawPath);
  try {
    const data = Buffer.from(await Bun.file(keyPath).arrayBuffer());
    if (data.length === 0) {
      throw new SshKeyFileError(
        "EMPTY",
        `The private key file ${keyPath} on ${thisMachine()} is empty. Point the target at a real key file, or ${newKeyHint()}.`,
      );
    }
    return data;
  } catch (err) {
    if (err instanceof SshKeyFileError) throw err;
    const message = describeKeyFileError(err, keyPath);
    if (message) throw new SshKeyFileError(errorCode(err), message);
    throw new SshKeyFileError(
      errorCode(err) || "READ_FAILED",
      `The private key file ${keyPath} on ${thisMachine()} could not be read (${errorText(err)}). Check the file, then try again.`,
    );
  }
}

function hostKeyMessage(
  target: SshTarget,
  rejection: HostKeyRejection,
): string {
  const server = `${target.host}:${target.port}`;
  const fp = rejection.fingerprint;
  switch (rejection.reason) {
    case "unknown":
      return `The host key of ${server} is not known on ${thisMachine()}, so the connection was stopped. Its fingerprint is ${fp}. Check that it is the server's key (ask its owner, or run \`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` on the server), then connect once from this machine with \`ssh -p ${target.port} ${target.username}@${target.host}\` and accept it, which adds it to ${rejection.knownHostsPath}.`;
    case "changed":
      return `The host key of ${server} (${fp}) does not match the key saved for it in ${rejection.knownHostsPath}, so the connection was stopped. The server may have been reinstalled, or someone may be intercepting the connection. Check with the server's owner; only if the new key is right, remove the old entry with \`ssh-keygen -R ${rejection.target}\` and connect again.`;
    case "revoked":
      return `The host key of ${server} (${fp}) is marked as revoked in ${rejection.knownHostsPath}, so the connection was stopped. Ask the server's owner for its current key.`;
    case "pinned-mismatch":
      return `The host key of ${server} (${fp}) does not match the fingerprint saved with this target, so the connection was stopped. Check with the server's owner, then correct the target's host key fingerprint.`;
    case "known-hosts-unreadable":
      return `The known hosts file ${rejection.knownHostsPath} on ${thisMachine()} could not be read, so the host key of ${server} could not be checked. Give the user the agent runs as read access to it.`;
    case "known-hosts-unwritable":
      return `The host key of ${server} (${fp}) could not be saved to ${rejection.knownHostsPath} on ${thisMachine()}. Give the user the agent runs as write access to that file and its folder.`;
  }
}

/**
 * A plain message for a failed SSH connection to `target`: what went wrong
 * and what to do. `hostKey` is the verifier's reason when it refused the
 * server's key.
 */
export function describeSshError(
  err: unknown,
  target: SshTarget,
  hostKey?: HostKeyRejection | null,
): string {
  if (err instanceof SshKeyFileError) return err.message;
  if (hostKey) return hostKeyMessage(target, hostKey);

  const server = `${target.host}:${target.port}`;
  const text = errorText(err);
  const code = errorCode(err);
  const keyPath = target.privateKeyPath
    ? expandPath(target.privateKeyPath)
    : null;

  if (keyPath) {
    const fileMessage = describeKeyFileError(err, keyPath);
    if (fileMessage) return fileMessage;
  }

  if (/cannot parse privatekey/i.test(text)) {
    const file = keyPath ?? "the private key";
    if (/passphrase|encrypted|decrypt/i.test(text)) {
      return `The private key ${file} is protected by a passphrase, and VibeControls cannot unlock a passphrase-protected key. Use a separate key without a passphrase for VibeControls (for example \`ssh-keygen -t ed25519 -N "" -f ~/.ssh/vibecontrols_ed25519\`, then add the .pub file to ~/.ssh/authorized_keys on the target), or sign in with a password.`;
    }
    return `The file ${file} is not a private key VibeControls can read. Point the target at an OpenSSH or PEM private key (not the .pub file), or ${newKeyHint()}.`;
  }

  switch (code) {
    case "ECONNREFUSED":
      return `${server} refused the connection from ${thisMachine()}. Check that an SSH server runs on ${target.host} and listens on port ${target.port}, and that no firewall blocks it.`;
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "EAI_NONAME":
      return `The host name ${target.host} could not be found from ${thisMachine()}. Check the host name of the target and this machine's network or DNS.`;
    case "ETIMEDOUT":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return `${server} could not be reached from ${thisMachine()} (${code}). Check that the host is on, that its address and port are right, and that no firewall or VPN blocks the way.`;
    case "ECONNRESET":
      return `${server} closed the connection during setup. Check that port ${target.port} is an SSH server and that it accepts connections from ${thisMachine()}.`;
    default:
      break;
  }

  if (/timed out while waiting for handshake/i.test(text)) {
    return `${server} did not finish the SSH handshake in time. Check that port ${target.port} is an SSH server and that the host is reachable from ${thisMachine()}.`;
  }
  if (
    errorLevel(err) === "client-authentication" ||
    /all configured authentication methods failed/i.test(text)
  ) {
    return keyPath
      ? `${server} refused the sign-in of ${target.username} with the key ${keyPath}. Check the user name, and that the public key of this key (${keyPath}.pub) is in ~/.ssh/authorized_keys of ${target.username} on the target.`
      : `${server} refused the sign-in of ${target.username}. Check the user name and the password of this target.`;
  }
  return `The SSH connection to ${server} failed: ${text}`;
}
