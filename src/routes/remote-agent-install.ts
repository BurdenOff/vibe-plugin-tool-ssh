/**
 * Remote agent installation routes.
 *
 * Installs vibecontrols-agent on a target server via SSH. This is a
 * long-running operation — progress is reported via WebSocket events.
 *
 * The installer never registers the new agent with a workspace and never
 * sends any credential to the target. When registration is requested the
 * job ends "failed" with a message that the agent is installed and must be
 * paired from the app (BOFF-37127).
 *
 * Registry URL resolution (for @vibecontrols packages):
 *   1. hostServices.getPluginRegistry() — reads from agent config/env
 *   2. Fallback: https://registry.npmjs.org
 */

import { Elysia } from "elysia";
import { Client } from "ssh2";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { expandPath } from "../utils/expand-path";
import { missingOpenSshReason } from "../utils/local-openssh.js";
import { buildVerifiedConnectConfig } from "../utils/ssh-connect.js";
import {
  describeSshError,
  type HostKeyRejection,
} from "../utils/ssh-errors.js";
import {
  REMOTE_PATH,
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
} from "./remote-agent-commands.js";
import type {
  HostServices,
  SSHConnection,
  RemoteAgentInstallJob,
  RemoteAgentInstallStep,
  StartAgentInstallBody,
  BatchInstallBody,
  UninstallAgentBody,
} from "../types.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_REGISTRY = "https://registry.npmjs.org";

// ---------------------------------------------------------------------------
// In-memory job tracking
// ---------------------------------------------------------------------------

const installJobs = new Map<string, RemoteAgentInstallJob>();

// ---------------------------------------------------------------------------
// KV / SSH helpers
// ---------------------------------------------------------------------------

async function getConnectionById(
  storage: HostServices["storage"],
  id: string,
): Promise<SSHConnection | undefined> {
  const raw = await storage.get("ssh", "connections");
  if (!raw) return undefined;
  const all = JSON.parse(raw) as SSHConnection[];
  return all.find((c) => c.id === id);
}

const buildConnectConfig = buildVerifiedConnectConfig;

function sshExec(
  client: InstallSshClient,
  command: string,
  timeoutMs = 60_000,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Command timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        return reject(err);
      }

      let stdout = "";
      let stderr = "";

      stream.on("data", (data: Buffer) => {
        stdout += data.toString();
      });
      stream.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
      });
      stream.on("close", (code: number) => {
        clearTimeout(timer);
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code });
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Installation step definitions
// ---------------------------------------------------------------------------

export const INSTALL_STEPS: Array<{ name: string }> = [
  { name: "connect" },
  { name: "detect_os" },
  { name: "install_bun" },
  { name: "install_agent" },
  { name: "configure" },
  { name: "start" },
  { name: "verify" },
  { name: "retrieve" },
  { name: "register" },
];

/** Index of the "register" step in {@link INSTALL_STEPS}. */
export const REGISTER_STEP = INSTALL_STEPS.findIndex(
  (s) => s.name === "register",
);

/** A fresh job with every step pending. */
export function createInstallJob(connectionId: string): RemoteAgentInstallJob {
  return {
    id: globalThis.crypto.randomUUID(),
    connectionId,
    status: "running",
    steps: INSTALL_STEPS.map((s) => ({
      name: s.name,
      status: "pending" as const,
    })),
    currentStep: 0,
    startedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Registration outcome (BOFF-37127)
// ---------------------------------------------------------------------------

/**
 * The job error when registration was requested. The install itself worked,
 * so the message says so and names the one step left: pairing from the app.
 */
export function buildNotRegisteredMessage(host: string): string {
  return (
    `The agent was installed on ${host} but was not registered with your workspace. ` +
    `To finish, pair it from the VibeControls app: run \`vibe pair\` on ${host} and approve the code in the app.`
  );
}

/** The register step's note when registration was not requested. */
export function buildRegistrationNotRequestedMessage(): string {
  return "Not registered with a workspace. Pair the agent from the VibeControls app (run `vibe pair` on the server) to add it.";
}

// ---------------------------------------------------------------------------
// Dependencies (replaceable in tests)
// ---------------------------------------------------------------------------

/** The SSH client surface the installer uses. */
export type InstallSshClient = Pick<Client, "on" | "connect" | "exec" | "end">;

export interface InstallDeps {
  createClient: () => InstallSshClient;
  buildConnectConfig: typeof buildVerifiedConnectConfig;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: InstallDeps = {
  createClient: () => new Client(),
  buildConnectConfig: buildVerifiedConnectConfig,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

// ---------------------------------------------------------------------------
// Run the installation pipeline
// ---------------------------------------------------------------------------

export async function runInstallation(
  job: RemoteAgentInstallJob,
  connConfig: SSHConnection,
  agentPort: number,
  hostServices: HostServices,
  // agentName is accepted for API compatibility; it was only used by the
  // removed in-installer registration.
  options: { autoRegister?: boolean; agentName?: string } = {},
  deps: InstallDeps = defaultDeps,
): Promise<void> {
  const { broadcast } = hostServices;
  const { sleep } = deps;
  const sshClient = deps.createClient();

  // Resolve registry URL from agent config
  const registryUrl = hostServices.getPluginRegistry?.() ?? DEFAULT_REGISTRY;

  function emitProgress() {
    if (broadcast) broadcast("ssh:install:progress", { ...job });
  }

  function updateStep(
    stepIdx: number,
    status: RemoteAgentInstallStep["status"],
    message?: string,
  ) {
    const step = job.steps[stepIdx];
    if (!step) return;
    step.status = status;
    if (message) step.message = message;
    job.currentStep = stepIdx;
    emitProgress();
  }

  function fail(stepIdx: number, error: string) {
    updateStep(stepIdx, "failed", error);
    job.status = "failed";
    job.error = error;
    job.completedAt = new Date().toISOString();
    if (broadcast) broadcast("ssh:install:failed", { ...job });
    sshClient.end();
  }

  try {
    // ── Step 0: Connect ──────────────────────────────────────────────
    updateStep(0, "running");

    // Reading the key and the handshake fail on the connect step, with the
    // cause and the next step in plain words (BOFF-36198).
    let hostKeyRejection: HostKeyRejection | null = null;
    try {
      const connectConfig = await deps.buildConnectConfig(connConfig, {
        onReject: (rejection) => {
          hostKeyRejection = rejection;
        },
      });
      await new Promise<void>((resolve, reject) => {
        sshClient.on("ready", () => resolve());
        sshClient.on("error", (err) => reject(err));
        sshClient.connect({ ...connectConfig, readyTimeout: 15_000 });
      });
    } catch (connectErr) {
      return fail(
        0,
        describeSshError(connectErr, connConfig, hostKeyRejection),
      );
    }

    updateStep(0, "completed", "Connected successfully");

    // ── Step 1: Detect OS and architecture ───────────────────────────
    updateStep(1, "running");
    const { stdout: osInfo } = await sshExec(sshClient, "uname -s && uname -m");
    const [osName, arch] = osInfo.split("\n");
    updateStep(1, "completed", `${osName} ${arch}`);

    if (osName !== "Linux" && osName !== "Darwin") {
      return fail(1, `Unsupported OS: ${osName}. Only Linux and macOS.`);
    }

    // ── Step 2: Install Bun ──────────────────────────────────────────
    updateStep(2, "running");
    const { code: bunCheck } = await sshExec(
      sshClient,
      `${REMOTE_PATH} && which bun 2>/dev/null`,
    );
    if (bunCheck !== 0) {
      // Install prerequisites (unzip) — try without sudo first
      updateStep(2, "running", "Installing prerequisites...");
      await sshExec(
        sshClient,
        "which unzip >/dev/null 2>&1 || " +
          "(apt-get update -qq && apt-get install -y -qq unzip 2>/dev/null || " +
          "sudo apt-get update -qq && sudo apt-get install -y -qq unzip 2>/dev/null || " +
          "yum install -y -q unzip 2>/dev/null || " +
          "sudo yum install -y -q unzip 2>/dev/null || " +
          "apk add --quiet unzip 2>/dev/null || true)",
        60_000,
      );

      updateStep(2, "running", "Installing Bun...");
      const { code: bunInstall, stderr: bunErr } = await sshExec(
        sshClient,
        `curl -fsSL https://bun.sh/install | bash && ${REMOTE_PATH} && bun --version`,
        120_000,
      );
      if (bunInstall !== 0) {
        return fail(2, `Failed to install Bun: ${bunErr}`);
      }
      updateStep(2, "completed", "Bun installed");
    } else {
      updateStep(2, "skipped", "Bun already installed");
    }

    // ── Step 3: Install vibecontrols-agent ────────────────────────────
    updateStep(3, "running");
    const { code: agentCheck } = await sshExec(
      sshClient,
      `${REMOTE_PATH} && which vibe 2>/dev/null`,
    );
    if (agentCheck !== 0) {
      updateStep(
        3,
        "running",
        `Installing agent (registry: ${registryUrl})...`,
      );

      // Strategy 1: Try bun install -g from registry
      const { code: installCode } = await sshExec(
        sshClient,
        buildAgentInstallCommand(registryUrl),
        300_000,
      );

      if (installCode !== 0) {
        // Strategy 2: npm pack locally, SCP tarball, extract on remote
        updateStep(
          3,
          "running",
          "Registry unavailable, transferring directly...",
        );
        try {
          // The fallback packs a local agent checkout, so it only runs when
          // the operator configured one (agent:packageDir). Without it the
          // registry failure is the answer.
          const agentDir = await hostServices.getConfig?.("agent:packageDir");
          if (!agentDir) {
            return fail(
              3,
              `Could not install the agent from ${registryUrl}. Check that the target can reach the registry (curl -I ${registryUrl}), then try again.`,
            );
          }

          // The transfer uses the local scp: name it when it is missing.
          const missingScp = missingOpenSshReason("scp");
          if (missingScp) return fail(3, missingScp);

          // npm pack runs locally — use the OS tmpdir for cross-platform
          // correctness even though SSH itself only targets POSIX hosts.
          const localTmpDir = tmpdir();
          const packResult = Bun.spawnSync(
            ["npm", "pack", "--pack-destination", localTmpDir],
            { cwd: agentDir, stdout: "pipe", stderr: "pipe" },
          );
          const tgzName = packResult.stdout.toString().trim().split("\n").pop();
          const tgzPath = tgzName ? joinPath(localTmpDir, tgzName) : "";

          if (!tgzPath || !(await Bun.file(tgzPath).exists())) {
            return fail(3, "Failed to pack agent for transfer");
          }

          // SCP to remote (enforce strict known_hosts policy)
          const scpArgs = [
            "-o",
            "StrictHostKeyChecking=yes",
            "-P",
            String(connConfig.port),
          ];
          if (connConfig.privateKeyPath) {
            scpArgs.push("-i", expandPath(connConfig.privateKeyPath));
          }
          scpArgs.push(
            tgzPath,
            `${connConfig.username}@${connConfig.host}:/tmp/vibecontrols-agent.tgz`,
          );

          const scpResult = Bun.spawnSync(["scp", ...scpArgs]);
          if (scpResult.exitCode !== 0) {
            return fail(3, "Failed to transfer agent package via SCP");
          }

          // Extract and set up on remote
          const { code: setupCode2, stderr: setupErr2 } = await sshExec(
            sshClient,
            `${REMOTE_PATH} && ` +
              `mkdir -p $HOME/.vibecontrols/agent && ` +
              `cd $HOME/.vibecontrols/agent && ` +
              `tar xzf /tmp/vibecontrols-agent.tgz --strip-components=1 && ` +
              `bun install --production --ignore-scripts 2>/dev/null; ` +
              `mkdir -p $HOME/.local/bin && ` +
              `ln -sf $HOME/.vibecontrols/agent/dist/cli.js $HOME/.local/bin/vibe && ` +
              `chmod +x $HOME/.vibecontrols/agent/dist/cli.js && ` +
              `rm -f /tmp/vibecontrols-agent.tgz`,
            120_000,
          );
          if (setupCode2 !== 0) {
            return fail(
              3,
              `Failed to set up agent: ${setupErr2?.slice(0, 200)}`,
            );
          }

          // Verify vibe is available
          const { code: vibeCheck } = await sshExec(
            sshClient,
            `${REMOTE_PATH} && which vibe`,
          );
          if (vibeCheck !== 0) {
            return fail(
              3,
              "Agent installed but 'vibe' command not found in PATH",
            );
          }
        } catch (transferErr) {
          return fail(
            3,
            `Failed to install agent: ${transferErr instanceof Error ? transferErr.message : "transfer failed"}`,
          );
        }
      }
      updateStep(3, "completed", "Agent installed");
    } else {
      updateStep(3, "skipped", "Agent already installed");
    }

    // ── Step 4: Configure agent ──────────────────────────────────────
    // There is nothing to configure before the first start: the port and the
    // install consent are passed to `vibe start`, and the tunnel plugin
    // installs cloudflared itself. This step checks that the installed CLI
    // runs and records its version.
    updateStep(4, "running");
    const {
      code: versionCode,
      stdout: versionOut,
      stderr: versionErr,
    } = await sshExec(sshClient, buildAgentVersionCommand(), 30_000);
    if (versionCode !== 0) {
      return fail(
        4,
        `The agent was installed but 'vibe --version' failed: ${(versionErr || versionOut).slice(0, 200)}`,
      );
    }
    const agentVersion = parseAgentVersion(versionOut);
    updateStep(
      4,
      "completed",
      agentVersion ? `Agent ${agentVersion} ready` : "Agent ready",
    );

    // ── Step 5: Start agent daemon ───────────────────────────────────
    updateStep(5, "running");

    // Check if an agent already answers on this port
    const { code: portCheck } = await sshExec(
      sshClient,
      buildAgentHealthCommand(agentPort),
      5_000,
    );
    if (portCheck === 0) {
      updateStep(5, "skipped", "Agent already running on this port");
    } else {
      const { code: startCode } = await sshExec(
        sshClient,
        buildAgentStartCommand(agentPort),
        90_000,
      );
      if (startCode !== 0) {
        const { stdout: logTail } = await sshExec(
          sshClient,
          buildStartLogTailCommand(),
          5_000,
        ).catch(() => ({ stdout: "", stderr: "", code: 1 }));
        return fail(
          5,
          `Failed to start the agent (exit ${startCode})${logTail ? `: ${logTail.slice(-300)}` : ""}`,
        );
      }
      updateStep(5, "completed", "Agent started");
    }

    // ── Step 6: Verify health ────────────────────────────────────────
    updateStep(6, "running");

    await sleep(3000);

    let healthy = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { code: healthCode } = await sshExec(
        sshClient,
        buildAgentHealthCommand(agentPort),
        5_000,
      );
      if (healthCode === 0) {
        healthy = true;
        break;
      }
      await sleep(2000);
    }

    if (!healthy) {
      const { stdout: logTail } = await sshExec(
        sshClient,
        buildStartLogTailCommand(),
        5_000,
      ).catch(() => ({ stdout: "", stderr: "", code: 1 }));
      return fail(
        6,
        `The agent did not answer on port ${agentPort} after 8 checks${logTail ? `: ${logTail.slice(-300)}` : ""}`,
      );
    }

    updateStep(6, "completed", "Agent is healthy");

    // ── Step 7: Retrieve agent details ───────────────────────────────
    updateStep(7, "running");

    let tunnelUrl: string | undefined;

    // The API key comes from the agent's own CLI (local key store); the
    // HTTP endpoint needs the key itself.
    const { stdout: keyOut } = await sshExec(
      sshClient,
      buildAgentKeyCommand(),
      15_000,
    ).catch(() => ({ stdout: "", stderr: "", code: 1 }));
    const apiKey = parseAgentKey(keyOut);

    const { stdout: identityOut } = await sshExec(
      sshClient,
      buildAgentIdentityCommand(agentPort),
      5_000,
    ).catch(() => ({ stdout: "", stderr: "", code: 1 }));
    const identity = parseAgentIdentity(identityOut);
    const hostname = identity.hostname ?? connConfig.host;
    const platform = identity.platform ?? "linux";
    const architecture = identity.architecture ?? "x86_64";

    // Wait for the tunnel (the tunnel plugin may first install cloudflared).
    let tunnelNote: string | undefined;
    for (let i = 0; i < 12; i++) {
      const { stdout: urlOut } = await sshExec(
        sshClient,
        buildAgentUrlCommand(agentPort),
        15_000,
      ).catch(() => ({ stdout: "", stderr: "", code: 1 }));
      const state = parseAgentUrl(urlOut);
      if (state.tunnelUrl) {
        tunnelUrl = state.tunnelUrl;
        break;
      }
      if (state.status === "disabled") {
        tunnelNote = "tunnel disabled on the target";
        break;
      }
      if (state.status === "failed") {
        tunnelNote = `tunnel failed: ${state.tunnelError ?? "unknown error"}`;
        break;
      }
      await sleep(5000);
    }

    updateStep(
      7,
      "completed",
      tunnelUrl
        ? `Tunnel: ${tunnelUrl}`
        : `Details retrieved (no tunnel${tunnelNote ? `: ${tunnelNote}` : ""})`,
    );

    job.result = {
      agentUrl: tunnelUrl || `http://${connConfig.host}:${agentPort}`,
      agentPort,
      apiKey,
      tunnelUrl,
      hostname,
      platform,
      architecture,
    };

    // ── Step 8: Register with the workspace ─────────────────────────
    // The installer does not register the new agent. Registering it here
    // would mean handing the target a long-lived workspace credential
    // (this agent's own gateway client secret), so no credential of any
    // kind is sent to the target. The new agent joins the workspace
    // through pairing, which issues it its own credential (BOFF-37127).
    if (options.autoRegister) {
      return fail(REGISTER_STEP, buildNotRegisteredMessage(connConfig.host));
    }
    updateStep(
      REGISTER_STEP,
      "skipped",
      buildRegistrationNotRequestedMessage(),
    );

    // Done
    job.status = "completed";
    job.completedAt = new Date().toISOString();

    if (broadcast) broadcast("ssh:install:complete", { ...job });

    sshClient.end();
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : "Unknown error";
    job.status = "failed";
    job.error = errMsg;
    job.completedAt = new Date().toISOString();
    if (broadcast) broadcast("ssh:install:failed", { ...job });
    sshClient.end();
  }
}

// ---------------------------------------------------------------------------
// Route factory
// ---------------------------------------------------------------------------

export function createRemoteAgentInstallRoutes(
  hostServices: HostServices,
  deps: InstallDeps = defaultDeps,
) {
  const { storage } = hostServices;

  return (
    new Elysia({ prefix: "/api/ssh/agent-install" })

      // -----------------------------------------------------------------------
      // GET /api/ssh/agent-install/jobs — list all install jobs
      // -----------------------------------------------------------------------
      .get("/jobs", () => {
        return { jobs: Array.from(installJobs.values()) };
      })

      // -----------------------------------------------------------------------
      // GET /api/ssh/agent-install/jobs/:id — get a specific job
      // -----------------------------------------------------------------------
      .get("/jobs/:id", ({ params, set }) => {
        const job = installJobs.get(params.id);
        if (!job) {
          set.status = 404;
          return { error: "Install job not found" };
        }
        return { job };
      })

      // -----------------------------------------------------------------------
      // POST /api/ssh/agent-install/start — begin remote agent installation
      // -----------------------------------------------------------------------
      .post("/start", async ({ body, set }) => {
        const {
          connectionId,
          agentPort = 3005,
          autoRegister = false,
          agentName,
        } = body as StartAgentInstallBody;

        const connConfig = await getConnectionById(storage, connectionId);
        if (!connConfig) {
          set.status = 404;
          return { error: "SSH connection not found" };
        }

        const job = createInstallJob(connectionId);
        const jobId = job.id;

        installJobs.set(jobId, job);

        // Run installation asynchronously
        runInstallation(
          job,
          connConfig,
          agentPort,
          hostServices,
          { autoRegister, agentName },
          deps,
        ).catch(() => {
          // Errors handled inside runInstallation
        });

        return { jobId, status: "running" };
      })

      // -----------------------------------------------------------------------
      // POST /api/ssh/agent-install/batch-start — install on multiple servers
      // -----------------------------------------------------------------------
      .post("/batch-start", async ({ body, set }) => {
        const {
          connectionIds,
          agentPort = 3005,
          autoRegister = false,
        } = body as BatchInstallBody;

        if (!connectionIds?.length) {
          set.status = 400;
          return { error: "No connection IDs provided" };
        }

        const jobs: Array<{ connectionId: string; jobId: string }> = [];

        for (const connectionId of connectionIds) {
          const connConfig = await getConnectionById(storage, connectionId);
          if (!connConfig) continue;

          const job = createInstallJob(connectionId);
          const jobId = job.id;

          installJobs.set(jobId, job);
          jobs.push({ connectionId, jobId });

          // Run each installation asynchronously (in parallel)
          runInstallation(
            job,
            connConfig,
            agentPort,
            hostServices,
            { autoRegister },
            deps,
          ).catch(() => {});
        }

        return { jobs, total: jobs.length };
      })

      // -----------------------------------------------------------------------
      // POST /api/ssh/agent-install/uninstall — uninstall agent from remote
      // -----------------------------------------------------------------------
      .post("/uninstall", async ({ body, set }) => {
        const { connectionId } = body as UninstallAgentBody;

        const connConfig = await getConnectionById(storage, connectionId);
        if (!connConfig) {
          set.status = 404;
          return { error: "SSH connection not found" };
        }

        const sshClient = new Client();
        let hostKeyRejection: HostKeyRejection | null = null;
        try {
          const connectConfig = await buildConnectConfig(connConfig, {
            onReject: (rejection) => {
              hostKeyRejection = rejection;
            },
          });
          await new Promise<void>((resolve, reject) => {
            sshClient.on("ready", () => resolve());
            sshClient.on("error", (err) => reject(err));
            sshClient.connect({ ...connectConfig, readyTimeout: 15_000 });
          });
        } catch (connectErr) {
          sshClient.end();
          set.status = 502;
          return {
            error: describeSshError(connectErr, connConfig, hostKeyRejection),
          };
        }

        try {
          // Stop running agent processes
          await sshExec(
            sshClient,
            'pkill -f "bun.*index.ts" 2>/dev/null; pkill -f "vibe" 2>/dev/null',
            10_000,
          ).catch(() => {});

          // Remove agent files
          await sshExec(sshClient, "rm -rf $HOME/.vibecontrols/agent", 10_000);

          // Remove symlink
          await sshExec(sshClient, "rm -f $HOME/.local/bin/vibe", 10_000);

          // Remove vibecontrols state
          await sshExec(sshClient, "rm -rf $HOME/.vibecontrols", 10_000);
        } finally {
          sshClient.end();
        }

        return { success: true, message: "Agent uninstalled" };
      })
  );
}
