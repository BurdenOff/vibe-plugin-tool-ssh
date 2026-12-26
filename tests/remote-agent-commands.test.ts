import { describe, expect, it } from "bun:test";

import {
  AGENT_PACKAGE,
  buildAgentHealthCommand,
  buildAgentIdentityCommand,
  buildAgentInstallCommand,
  buildAgentKeyCommand,
  buildAgentStartCommand,
  buildAgentUrlCommand,
  buildAgentVersionCommand,
  buildStartLogTailCommand,
  parseAgentIdentity,
  parseAgentKey,
  parseAgentUrl,
  parseAgentVersion,
  shellQuote,
  validateAgentPort,
  validateRegistryUrl,
} from "../src/routes/remote-agent-commands.js";

describe("BOFF-33901: remote agent install commands follow the current agent CLI", () => {
  it("installs the published @vibecontrols/agent package from the quoted registry", () => {
    const cmd = buildAgentInstallCommand("https://registry.npmjs.org");
    expect(AGENT_PACKAGE).toBe("@vibecontrols/agent");
    expect(cmd).toContain(
      "npm_config_registry='https://registry.npmjs.org' bun install -g @vibecontrols/agent@latest --no-cache",
    );
    expect(cmd).not.toContain("vibecontrols-agent");
  });

  it("refuses registry URLs that are not http(s), carry credentials or contain whitespace", () => {
    expect(() => validateRegistryUrl("file:///etc/passwd")).toThrow(
      /http\(s\)/,
    );
    expect(() => validateRegistryUrl("not a url")).toThrow(/Invalid/);
    expect(() =>
      validateRegistryUrl("https://user:secret@registry.example.com"),
    ).toThrow(/credentials/);
    expect(() =>
      validateRegistryUrl("https://registry.example.com/a\tb"),
    ).toThrow();
    expect(validateRegistryUrl(" https://registry.example.com/npm/ ")).toBe(
      "https://registry.example.com/npm/",
    );
  });

  it("quotes values containing single quotes for the remote shell", () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
    const cmd = buildAgentInstallCommand("https://r.example.com/x'y");
    expect(cmd).toContain(
      `npm_config_registry='https://r.example.com/x'\\''y'`,
    );
  });

  it("checks the CLI with vibe --version instead of the removed vibe setup --non-interactive", () => {
    const cmd = buildAgentVersionCommand();
    expect(cmd).toEndWith("vibe --version");
    expect(cmd).not.toContain("setup");
    expect(cmd).not.toContain("--non-interactive");
  });

  it("starts the daemon with -p, accepts the consent and detaches from the SSH channel", () => {
    const cmd = buildAgentStartCommand(3105);
    expect(cmd).toContain("vibe start -p 3105 -y --plain --no-wait");
    expect(cmd).toContain("</dev/null");
    expect(cmd).toContain("2>&1");
    expect(cmd).not.toContain("PORT=");
    expect(buildStartLogTailCommand()).toContain("tail -n 20");
  });

  it("validates the agent port everywhere it is used", () => {
    expect(validateAgentPort(3005)).toBe(3005);
    for (const bad of [80, 0, 70000, 3005.5, Number.NaN]) {
      expect(() => validateAgentPort(bad)).toThrow(/1024 to 65535/);
      expect(() => buildAgentStartCommand(bad)).toThrow();
      expect(() => buildAgentHealthCommand(bad)).toThrow();
      expect(() => buildAgentIdentityCommand(bad)).toThrow();
      expect(() => buildAgentUrlCommand(bad)).toThrow();
    }
    expect(buildAgentHealthCommand(3005)).toBe(
      "curl -sf http://127.0.0.1:3005/health",
    );
    expect(buildAgentIdentityCommand(3005)).toBe(
      "curl -sf http://127.0.0.1:3005/api/agent/identity",
    );
  });

  it("reads the key and the URL through the agent's own CLI", () => {
    expect(buildAgentKeyCommand()).toEndWith(
      "vibe key show --json --show-secret",
    );
    expect(buildAgentUrlCommand(3105)).toEndWith(
      "vibe url --json --agent-url 'http://127.0.0.1:3105'",
    );
  });

  it("parses the identity, including the older arch field", () => {
    expect(
      parseAgentIdentity(
        JSON.stringify({
          hostname: "box",
          platform: "linux",
          architecture: "x64",
          agentVersion: "2026.1226.9",
        }),
      ),
    ).toEqual({
      hostname: "box",
      platform: "linux",
      architecture: "x64",
      agentVersion: "2026.1226.9",
    });
    expect(parseAgentIdentity(JSON.stringify({ arch: "arm64" }))).toEqual({
      hostname: undefined,
      platform: undefined,
      architecture: "arm64",
      agentVersion: undefined,
    });
    expect(parseAgentIdentity("not json")).toEqual({});
    expect(parseAgentIdentity("[1]")).toEqual({});
  });

  it("treats a missing or redacted key as no key", () => {
    expect(parseAgentKey(JSON.stringify({ apiKey: "vk_abc" }))).toBe("vk_abc");
    expect(parseAgentKey(JSON.stringify({ apiKey: "[redacted]" }))).toBe(
      undefined,
    );
    expect(parseAgentKey(JSON.stringify({ apiKey: null }))).toBe(undefined);
    expect(parseAgentKey("")).toBe(undefined);
  });

  it("parses vibe url --json: an https tunnel, or why there is none", () => {
    expect(
      parseAgentUrl(
        JSON.stringify({
          url: "https://a.trycloudflare.com",
          tunnelUrl: "https://a.trycloudflare.com",
          isTunnel: true,
        }),
      ),
    ).toEqual({
      tunnelUrl: "https://a.trycloudflare.com",
      status: undefined,
      tunnelError: undefined,
    });
    expect(
      parseAgentUrl(JSON.stringify({ tunnelUrl: null, status: "disabled" })),
    ).toEqual({
      tunnelUrl: undefined,
      status: "disabled",
      tunnelError: undefined,
    });
    expect(
      parseAgentUrl(
        JSON.stringify({ status: "failed", tunnelError: "no cloudflared" }),
      ).tunnelError,
    ).toBe("no cloudflared");
    expect(
      parseAgentUrl(JSON.stringify({ tunnelUrl: "http://plain.example" }))
        .tunnelUrl,
    ).toBe(undefined);
    expect(parseAgentUrl("oops")).toEqual({});
  });

  it("parses the version from vibe --version", () => {
    expect(parseAgentVersion("2026.1226.9\n")).toBe("2026.1226.9");
    expect(parseAgentVersion("vibe 2026.1226.9")).toBe("2026.1226.9");
    expect(parseAgentVersion("")).toBe(undefined);
  });
});
