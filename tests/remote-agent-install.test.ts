/**
 * BOFF-37127: the remote agent installer must never report a requested
 * registration as done, and must never send a credential to the target.
 */
import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";

import {
  INSTALL_STEPS,
  REGISTER_STEP,
  buildNotRegisteredMessage,
  buildRegistrationNotRequestedMessage,
  createInstallJob,
  runInstallation,
  type InstallDeps,
  type InstallSshClient,
} from "../src/routes/remote-agent-install.js";
import { createRemoteAgentInstallRoutes } from "../src/routes/remote-agent-install.js";
import type {
  HostServices,
  RemoteAgentInstallJob,
  SSHConnection,
} from "../src/types.js";

// Synthetic values built at runtime so no literal looks like a credential.
const CLIENT_SECRET = ["synthetic", "client", "secret", "37127"].join("-");
const CLIENT_ID = ["synthetic", "client", "id"].join("-");
const AGENT_KEY = ["synthetic", "agent", "key"].join("-");
const WORKSPACE_ID = "00000000-0000-4000-8000-000000037127";

const CONNECTION: SSHConnection = {
  id: "conn-1",
  serverName: "build-box",
  host: "203.0.113.10",
  port: 22,
  username: "deploy",
  privateKeyPath: "~/.ssh/id_ed25519",
  createdAt: new Date(0).toISOString(),
};

/** Canned answers for the commands the installer runs on the target. */
function answer(command: string): { stdout: string; code: number } {
  if (command.startsWith("uname")) return { stdout: "Linux\nx86_64", code: 0 };
  if (command.includes("which bun")) return { stdout: "/bin/bun", code: 0 };
  if (command.includes("which vibe")) return { stdout: "/bin/vibe", code: 0 };
  if (command.includes("vibe --version")) {
    return { stdout: "vibe 2026.1230.1", code: 0 };
  }
  if (command.includes("/health")) return { stdout: "ok", code: 0 };
  if (command.includes("vibe key show")) {
    return { stdout: JSON.stringify({ apiKey: AGENT_KEY }), code: 0 };
  }
  if (command.includes("/api/agent/identity")) {
    return {
      stdout: JSON.stringify({
        hostname: "build-box",
        platform: "linux",
        architecture: "x86_64",
      }),
      code: 0,
    };
  }
  if (command.includes("vibe url")) {
    return {
      stdout: JSON.stringify({ tunnelUrl: "https://build-box.example.test" }),
      code: 0,
    };
  }
  return { stdout: "", code: 0 };
}

class FakeStream extends EventEmitter {
  readonly stderr = new EventEmitter();
}

/** An SSH client that records every command and answers from `answer`. */
type Answer = { stdout: string; code: number };
type Override = (command: string) => Answer | undefined;

function createFakeClient(
  commands: string[],
  override?: Override,
): InstallSshClient {
  const events = new EventEmitter();
  const client = {
    on(event: string, listener: (...args: unknown[]) => void) {
      events.on(event, listener);
      return client;
    },
    connect() {
      queueMicrotask(() => events.emit("ready"));
      return client;
    },
    exec(
      command: string,
      callback: (err: Error | undefined, stream: FakeStream) => void,
    ) {
      commands.push(command);
      const stream = new FakeStream();
      callback(undefined, stream);
      const { stdout, code } = override?.(command) ?? answer(command);
      queueMicrotask(() => {
        if (stdout) stream.emit("data", Buffer.from(stdout));
        stream.emit("close", code);
      });
      return true;
    },
    end() {
      return client;
    },
  };
  // The fake implements only the members the installer calls; the cast
  // narrows it to the ssh2 signatures, which are overloaded.
  return client as unknown as InstallSshClient;
}

interface Harness {
  commands: string[];
  events: Array<{ type: string; payload: unknown }>;
  workspaceQueryCalls: number;
  configReads: string[];
  hostServices: HostServices;
  deps: InstallDeps;
}

function createHarness(
  override?: Override,
  config: Record<string, string> = {
    "gateway-auth:clientId": CLIENT_ID,
    "gateway-auth:clientSecret": CLIENT_SECRET,
    "gateway-auth:globalGatewayUrl": "https://global.example.test",
    "gateway-auth:workspaceGatewayUrl": "https://workspaces.example.test",
  },
): Harness {
  const harness: Harness = {
    commands: [],
    events: [],
    workspaceQueryCalls: 0,
    configReads: [],
    hostServices: {} as HostServices,
    deps: {} as InstallDeps,
  };
  harness.hostServices = {
    storage: {
      get: (namespace, key) =>
        Promise.resolve(
          namespace === "ssh" && key === "connections"
            ? JSON.stringify([CONNECTION])
            : null,
        ),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(true),
      keys: () => Promise.resolve([]),
    },
    broadcast: (type, payload) => {
      harness.events.push({ type, payload });
    },
    getPluginRegistry: () => "https://registry.npmjs.org",
    isGatewayConfigured: () => true,
    getWorkspaceId: () => Promise.resolve(WORKSPACE_ID),
    getConfig: (key) => {
      harness.configReads.push(key);
      return Promise.resolve(config[key]);
    },
    workspaceQuery: <T>() => {
      harness.workspaceQueryCalls += 1;
      return Promise.resolve({ data: {} as T });
    },
  };
  harness.deps = {
    createClient: () => createFakeClient(harness.commands, override),
    buildConnectConfig: () =>
      Promise.resolve({ host: CONNECTION.host, port: CONNECTION.port }),
    sleep: () => Promise.resolve(),
  };
  return harness;
}

async function install(autoRegister: boolean, override?: Override) {
  const harness = createHarness(override);
  const job = createInstallJob(CONNECTION.id);
  await runInstallation(
    job,
    CONNECTION,
    3005,
    harness.hostServices,
    { autoRegister, agentName: "build-box" },
    harness.deps,
  );
  return { harness, job };
}

describe("BOFF-37127: remote agent install registration outcome", () => {
  it("register is the last install step", () => {
    expect(INSTALL_STEPS[REGISTER_STEP]?.name).toBe("register");
    expect(REGISTER_STEP).toBe(INSTALL_STEPS.length - 1);
  });

  it("ends the job failed when registration was requested, and says the agent is installed but not registered", async () => {
    const { harness, job } = await install(true);

    const expected = buildNotRegisteredMessage(CONNECTION.host);
    expect(job.status).toBe("failed");
    expect(job.error).toBe(expected);
    expect(job.completedAt).toBeDefined();
    expect(job.steps[REGISTER_STEP]?.status).toBe("failed");
    expect(job.steps[REGISTER_STEP]?.message).toBe(expected);
    // Every earlier step succeeded or was skipped: the agent is installed.
    for (const step of job.steps.slice(0, REGISTER_STEP)) {
      expect(["completed", "skipped"]).toContain(step.status);
    }
    expect(job.result?.agentUrl).toBe("https://build-box.example.test");
    expect(job.result?.backendAgentId).toBeUndefined();

    const types = harness.events.map((e) => e.type);
    expect(types).toContain("ssh:install:failed");
    expect(types).not.toContain("ssh:install:complete");
  });

  it("does not call the workspace gateway to register the agent", async () => {
    const { harness } = await install(true);
    expect(harness.workspaceQueryCalls).toBe(0);
  });

  it("never reads the gateway client secret or client id", async () => {
    const { harness } = await install(true);
    expect(harness.configReads).not.toContain("gateway-auth:clientSecret");
    expect(harness.configReads).not.toContain("gateway-auth:clientId");
  });

  it("sends no client secret or gateway credential over SSH", async () => {
    for (const autoRegister of [true, false]) {
      const { harness } = await install(autoRegister);
      expect(harness.commands.length).toBeGreaterThan(0);
      for (const command of harness.commands) {
        expect(command).not.toContain(CLIENT_SECRET);
        expect(command).not.toContain(CLIENT_ID);
        expect(command).not.toContain("appClientSecret");
        expect(command).not.toContain("gateway-auth");
        expect(command).not.toContain(AGENT_KEY);
      }
    }
  });

  it("completes with the register step skipped when registration was not requested", async () => {
    const { harness, job } = await install(false);
    expect(job.status).toBe("completed");
    expect(job.error).toBeUndefined();
    expect(job.steps[REGISTER_STEP]?.status).toBe("skipped");
    expect(job.steps[REGISTER_STEP]?.message).toBe(
      buildRegistrationNotRequestedMessage(),
    );
    expect(harness.events.map((e) => e.type)).toContain("ssh:install:complete");
  });

  it("the not-registered message names the host and how to finish by pairing from the app", () => {
    const message = buildNotRegisteredMessage("203.0.113.10");
    expect(message).toContain("installed on 203.0.113.10");
    expect(message).toContain("not registered");
    expect(message).toContain("pair it from the VibeControls app");
    expect(message).toContain("vibe pair");
  });

  it("reads agent:packageDir asynchronously: with none set, a registry failure fails the install step", async () => {
    const { harness, job } = await install(true, (command) => {
      if (command.includes("which vibe")) return { stdout: "", code: 1 };
      if (command.includes("bun install -g")) return { stdout: "", code: 1 };
      return undefined;
    });
    expect(harness.configReads).toContain("agent:packageDir");
    expect(job.status).toBe("failed");
    expect(job.steps[3]?.status).toBe("failed");
    expect(job.error).toContain("Could not install the agent from");
  });

  it("still reports the registration as not done when no tunnel comes up", async () => {
    const { job } = await install(true, (command) =>
      command.includes("vibe url") ? { stdout: "{}", code: 0 } : undefined,
    );
    expect(job.steps[7]?.message).toBe("Details retrieved (no tunnel)");
    expect(job.result?.agentUrl).toBe("http://203.0.113.10:3005");
    expect(job.status).toBe("failed");
    expect(job.error).toBe(buildNotRegisteredMessage(CONNECTION.host));
  });
});

describe("BOFF-37127: install routes report the registration outcome", () => {
  async function waitForJob(
    app: ReturnType<typeof createRemoteAgentInstallRoutes>,
    jobId: string,
  ): Promise<RemoteAgentInstallJob> {
    for (let i = 0; i < 50; i++) {
      const res = await app.handle(
        new Request(`http://localhost/api/ssh/agent-install/jobs/${jobId}`),
      );
      const { job } = (await res.json()) as { job: RemoteAgentInstallJob };
      if (job.status !== "running") return job;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("install job did not finish");
  }

  it("POST /start with autoRegister ends the job failed with the pairing message and sends no secret", async () => {
    const harness = createHarness();
    const app = createRemoteAgentInstallRoutes(
      harness.hostServices,
      harness.deps,
    );
    const res = await app.handle(
      new Request("http://localhost/api/ssh/agent-install/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connectionId: CONNECTION.id,
          autoRegister: true,
        }),
      }),
    );
    const { jobId } = (await res.json()) as { jobId: string };
    const job = await waitForJob(app, jobId);
    expect(job.status).toBe("failed");
    expect(job.error).toBe(buildNotRegisteredMessage(CONNECTION.host));
    expect(harness.commands.join("\n")).not.toContain(CLIENT_SECRET);
  });

  it("POST /batch-start without autoRegister completes each job", async () => {
    const harness = createHarness();
    const app = createRemoteAgentInstallRoutes(
      harness.hostServices,
      harness.deps,
    );
    const res = await app.handle(
      new Request("http://localhost/api/ssh/agent-install/batch-start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionIds: [CONNECTION.id, "missing"] }),
      }),
    );
    const body = (await res.json()) as {
      jobs: Array<{ jobId: string }>;
      total: number;
    };
    expect(body.total).toBe(1);
    const job = await waitForJob(app, body.jobs[0]!.jobId);
    expect(job.status).toBe("completed");
    expect(job.steps[REGISTER_STEP]?.status).toBe("skipped");
  });
});
