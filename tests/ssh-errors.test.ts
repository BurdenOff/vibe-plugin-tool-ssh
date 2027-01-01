/**
 * BOFF-36198: SSH failures name the cause and the next step, not a raw
 * `ENOENT` or ssh2 message.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "ssh2";

import {
  computeHostKeySha256,
  createHostVerifier,
} from "../src/utils/host-verifier.js";
import { buildVerifiedConnectConfig } from "../src/utils/ssh-connect.js";
import {
  describeKeyFileError,
  describeSshError,
  type HostKeyRejection,
  readPrivateKeyFile,
  SshKeyFileError,
} from "../src/utils/ssh-errors.js";

const dir = mkdtempSync(join(tmpdir(), "ssh-errors-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const target = {
  host: "build.example.test",
  port: 2222,
  username: "deploy",
  privateKeyPath: join(dir, "id_ed25519"),
};

function withCode(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

/** What the connection attempt fails with, as the route would see it. */
function connectFailure(config: object): Promise<unknown> {
  return new Promise((resolve) => {
    const client = new Client();
    client.on("error", (err) => resolve(err));
    client.on("ready", () => {
      client.end();
      resolve(null);
    });
    try {
      client.connect({ ...config, readyTimeout: 5_000 });
    } catch (err) {
      resolve(err);
    }
  });
}

describe("key file problems", () => {
  it("names a missing key file, the machine and what to do, not ENOENT", async () => {
    const missing = join(dir, "does-not-exist");
    const err = await readPrivateKeyFile(missing).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SshKeyFileError);
    const message = (err as Error).message;
    expect(message).toContain(missing);
    expect(message).toContain("does not exist");
    expect(message).toContain(hostname());
    expect(message).toContain("ssh-keygen -t ed25519");
    expect(message).not.toContain("ENOENT");
  });

  it("says so for a Windows path that is missing (the live failure)", () => {
    const path = "C:\\Users\\lr4w\\.ssh\\id_ed25519";
    const message = describeKeyFileError(
      withCode("ENOENT", `ENOENT: no such file or directory, open ${path}`),
      path,
    );
    expect(message).toContain(`The private key file ${path} does not exist`);
    expect(message).not.toContain("ENOENT");
  });

  it("names an unreadable key file, a folder and a bad path", () => {
    expect(describeKeyFileError(withCode("EACCES"), "/k")).toContain(
      "cannot be read by the user the agent runs as (permission denied)",
    );
    expect(describeKeyFileError(withCode("EPERM"), "/k")).toContain(
      "permission denied",
    );
    expect(describeKeyFileError(withCode("EISDIR"), "/k")).toContain(
      "is a folder, not a key file",
    );
    expect(describeKeyFileError(withCode("ENOTDIR"), "/k")).toContain(
      "is not a valid file path",
    );
    expect(describeKeyFileError(withCode("ECONNREFUSED"), "/k")).toBeNull();
  });

  it("reads a key file, and refuses an empty one or a folder in plain words", async () => {
    const key = join(dir, "key");
    writeFileSync(key, "KEY DATA");
    expect((await readPrivateKeyFile(key)).toString()).toBe("KEY DATA");
    const empty = join(dir, "empty");
    writeFileSync(empty, "");
    const emptyErr = await readPrivateKeyFile(empty).catch((e: unknown) => e);
    expect((emptyErr as Error).message).toContain("is empty");
    const folderErr = await readPrivateKeyFile(dir).catch((e: unknown) => e);
    expect(folderErr).toBeInstanceOf(SshKeyFileError);
    expect((folderErr as Error).message).toContain(dir);
  });

  it("fails the connect config with the plain message", async () => {
    const err = await buildVerifiedConnectConfig({
      id: "c1",
      serverName: "build",
      ...target,
      privateKeyPath: join(dir, "absent"),
    }).catch((e: unknown) => e);
    expect(describeSshError(err, target)).toContain("does not exist");
  });
});

describe("keys ssh2 cannot use", () => {
  it("explains a passphrase-protected key, with ssh2's real message", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
      privateKeyEncoding: {
        type: "pkcs1",
        format: "pem",
        cipher: "aes-128-cbc",
        passphrase: "secret words",
      },
    });
    const err = await connectFailure({
      host: "127.0.0.1",
      port: 9,
      username: "deploy",
      privateKey,
    });
    const message = describeSshError(err, target);
    expect(message).toContain("is protected by a passphrase");
    expect(message).toContain(target.privateKeyPath);
    expect(message).not.toContain("secret words");
  });

  it("explains a wrong passphrase the same way", () => {
    const message = describeSshError(
      new Error("Cannot parse privateKey: Failed to decrypt private key"),
      target,
    );
    expect(message).toContain("is protected by a passphrase");
  });

  it("explains a file that is not a private key, with ssh2's real message", async () => {
    const err = await connectFailure({
      host: "127.0.0.1",
      port: 9,
      username: "deploy",
      privateKey: Buffer.from("ssh-ed25519 AAAA not a private key"),
    });
    const message = describeSshError(err, target);
    expect(message).toContain("is not a private key VibeControls can read");
  });
});

describe("network and sign-in problems", () => {
  it("explains a refused connection, with a real refused port", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((r) => server.close(() => r()));
    const err = await connectFailure({
      host: "127.0.0.1",
      port,
      username: "deploy",
      password: "unused",
    });
    const local = { ...target, host: "127.0.0.1", port };
    const message = describeSshError(err, local);
    expect(message).toContain(`127.0.0.1:${port} refused the connection`);
    expect(message).toContain(`listens on port ${port}`);
  });

  it("explains an unknown host name, a timeout and an unreachable host", () => {
    expect(describeSshError(withCode("ENOTFOUND"), target)).toContain(
      "The host name build.example.test could not be found",
    );
    expect(describeSshError(withCode("EAI_AGAIN"), target)).toContain(
      "could not be found",
    );
    expect(describeSshError(withCode("ETIMEDOUT"), target)).toContain(
      "build.example.test:2222 could not be reached",
    );
    expect(describeSshError(withCode("EHOSTUNREACH"), target)).toContain(
      "could not be reached",
    );
    expect(describeSshError(withCode("ECONNRESET"), target)).toContain(
      "closed the connection during setup",
    );
    expect(
      describeSshError(
        new Error("Timed out while waiting for handshake"),
        target,
      ),
    ).toContain("did not finish the SSH handshake in time");
  });

  it("explains a refused sign-in with a key and with a password", () => {
    const authErr = Object.assign(
      new Error("All configured authentication methods failed"),
      { level: "client-authentication" },
    );
    expect(describeSshError(authErr, target)).toContain(
      `refused the sign-in of deploy with the key ${target.privateKeyPath}`,
    );
    expect(
      describeSshError(authErr, { ...target, privateKeyPath: undefined }),
    ).toContain("Check the user name and the password");
  });

  it("keeps the cause of anything else", () => {
    expect(describeSshError(new Error("odd failure"), target)).toBe(
      "The SSH connection to build.example.test:2222 failed: odd failure",
    );
    expect(describeSshError("text", target)).toContain("failed: text");
  });
});

describe("host key problems", () => {
  const serverKey = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 4, 1, 2, 3, 4]),
  ]);
  const otherKey = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 4, 9, 9, 9, 9]),
  ]);
  const fingerprint = computeHostKeySha256(serverKey).openssh;

  function verify(
    knownHosts: string | null,
    extra: { hostKeyFingerprint?: string } = {},
  ): HostKeyRejection | null {
    const path = join(
      dir,
      `known_hosts_${Math.random().toString(36).slice(2)}`,
    );
    if (knownHosts !== null) writeFileSync(path, knownHosts);
    let rejection: HostKeyRejection | null = null;
    const ok = createHostVerifier({
      host: target.host,
      port: target.port,
      knownHostsPath: path,
      ...extra,
      onReject: (r) => {
        rejection = r;
      },
    })(serverKey);
    if (ok) expect(rejection).toBeNull();
    return rejection;
  }

  it("reports an unknown host with its fingerprint and how to accept it", () => {
    const rejection = verify(null);
    expect(rejection).toMatchObject({ reason: "unknown", fingerprint });
    const message = describeSshError(
      new Error("Host denied (verification failed)"),
      target,
      rejection,
    );
    expect(message).toContain("is not known on this agent's machine");
    expect(message).toContain(fingerprint);
    expect(message).toContain("ssh -p 2222 deploy@build.example.test");
  });

  it("reports a changed host key and warns before replacing it", () => {
    const line = `[build.example.test]:2222 ssh-ed25519 ${otherKey.toString("base64")}\n`;
    const rejection = verify(line);
    expect(rejection?.reason).toBe("changed");
    const message = describeSshError(new Error("x"), target, rejection);
    expect(message).toContain("does not match the key saved for it");
    expect(message).toContain("ssh-keygen -R [build.example.test]:2222");
  });

  it("reports a revoked key and a pinned fingerprint that does not match", () => {
    const revoked = `@revoked [build.example.test]:2222 ssh-ed25519 ${serverKey.toString("base64")}\n`;
    const r1 = verify(revoked);
    expect(r1?.reason).toBe("revoked");
    expect(describeSshError(new Error("x"), target, r1)).toContain(
      "marked as revoked",
    );
    const r2 = verify(null, {
      hostKeyFingerprint: computeHostKeySha256(otherKey).openssh,
    });
    expect(r2?.reason).toBe("pinned-mismatch");
    expect(describeSshError(new Error("x"), target, r2)).toContain(
      "does not match the fingerprint saved with this target",
    );
  });

  it("accepts a known key without a rejection", () => {
    const line = `[build.example.test]:2222 ssh-ed25519 ${serverKey.toString("base64")}\n`;
    expect(verify(line)).toBeNull();
    expect(verify(null, { hostKeyFingerprint: fingerprint })).toBeNull();
  });

  it("words the known_hosts file problems", () => {
    const base = {
      fingerprint,
      knownHostsPath: "/home/deploy/.ssh/known_hosts",
      target: "[build.example.test]:2222",
    };
    expect(
      describeSshError(new Error("x"), target, {
        ...base,
        reason: "known-hosts-unreadable",
      }),
    ).toContain("could not be read");
    expect(
      describeSshError(new Error("x"), target, {
        ...base,
        reason: "known-hosts-unwritable",
      }),
    ).toContain("could not be saved");
  });
});
