/**
 * BOFF-36198: the SSH plugin registers its routes on Windows agents too, and
 * names a missing local OpenSSH client instead of failing with a spawn error.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { createPlugin } from "../src/index.js";
import { expandPath } from "../src/utils/expand-path.js";
import {
  missingOpenSshReason,
  openSshInstallHint,
} from "../src/utils/local-openssh.js";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  });
}

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

describe("SSH plugin on a Windows agent", () => {
  it("mounts every route group and the session provider", async () => {
    setPlatform("win32");
    const mounted: unknown[] = [];
    const providers: string[] = [];
    const app = {
      use(plugin: unknown) {
        mounted.push(plugin);
        return app;
      },
    };
    const hostServices = {
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined,
        keys: async () => [],
      },
      serviceRegistry: {
        registerProvider: (kind: string, _p: unknown, name: string) => {
          providers.push(`${kind}:${name}`);
        },
      },
      getConfig: () => undefined,
    };
    const plugin = createPlugin({} as Parameters<typeof createPlugin>[0]);
    await plugin.onServerStart?.(
      app,
      hostServices as unknown as Parameters<
        NonNullable<typeof plugin.onServerStart>
      >[1],
    );
    // ssh, port-forward, terminal, agent-install, config-scan
    expect(mounted).toHaveLength(5);
    expect(providers).toEqual(["session:ssh"]);
    await plugin.onServerStop?.();
  });
});

describe("local OpenSSH client check", () => {
  it("is quiet when the program is on PATH", () => {
    expect(
      missingOpenSshReason(
        "ssh",
        () => "C:\\Windows\\System32\\OpenSSH\\ssh.exe",
        "win32",
      ),
    ).toBeNull();
  });

  it("names the missing program and how to add it on Windows", () => {
    const reason = missingOpenSshReason("scp", () => null, "win32");
    expect(reason).toContain("'scp'");
    expect(reason).toContain("OpenSSH Client");
    expect(reason).toContain("Add-WindowsCapability");
  });

  it("gives a fitting hint on Linux and macOS", () => {
    expect(openSshInstallHint("linux")).toContain("openssh-client");
    expect(openSshInstallHint("darwin")).toContain("/usr/bin");
    expect(missingOpenSshReason("ssh", () => null, "linux")).toContain(
      "openssh-client",
    );
  });
});

describe("expandPath", () => {
  it("expands a Windows-style ~\\ path to the home folder", () => {
    expect(expandPath("~\\.ssh\\id_ed25519")).toBe(
      resolve(homedir(), ".ssh\\id_ed25519"),
    );
    expect(expandPath("~/.ssh/id_ed25519")).toBe(
      resolve(homedir(), ".ssh/id_ed25519"),
    );
    expect(expandPath("~")).toBe(homedir());
    expect(expandPath("")).toBe("");
  });
});
