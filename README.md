# @vibecontrols/vibe-plugin-ssh

SSH connections & port forwarding plugin for [VibeControls Agent](https://www.npmjs.com/package/@vibecontrols/agent).

## Platform support

The plugin runs on Linux, macOS and Windows agents. SSH connections, saved
hosts, remote commands, port forwarding and the SSH config import use the
built-in ssh2 library and need no local program.

Two features start the OpenSSH client on the agent's machine:

- the remote terminal opens a local `ssh -N -L` port forward to `ttyd` on the
  destination;
- the direct agent transfer (used only when the destination cannot reach the
  npm registry and `agent:packageDir` is set) copies the package with `scp`.

Linux and macOS include the client. Windows 10, Windows 11 and Windows Server
2019 or newer include it as the optional feature **OpenSSH Client**, which is
on by default. If it was removed, those two features answer with a reason
that names the missing program and how to add it again (Settings > System >
Optional features, or `Add-WindowsCapability -Online -Name
OpenSSH.Client~~~~0.0.1.0` in an administrator PowerShell).

Destinations are Linux or macOS hosts: the commands the plugin runs there
(`ttyd`, `tar`, `chmod`, `nohup`) are POSIX commands. A private key path may
start with `~/` or, on Windows, `~\`.

## Installation

```bash
vibe plugin install @vibecontrols/vibe-plugin-ssh
```

Or install globally alongside the agent:

```bash
npm install -g @vibecontrols/vibe-plugin-ssh
```

Then register it:

```bash
vibe plugin list  # verify it shows up
```

## Features

- **SSH Connections** — Save, test, and manage SSH connection configs
- **Remote Execution** — Execute commands on remote servers via SSH
- **Port Forwarding** — Create and manage SSH port forwards (local → remote)
- **Real-time Output** — SSH command output streamed via Socket.IO events

## API Routes

Once installed, the plugin registers these routes on the agent:

| Method | Path                          | Description                 |
| ------ | ----------------------------- | --------------------------- |
| GET    | `/api/ssh/connections`        | List all SSH connections    |
| POST   | `/api/ssh/connections`        | Create a new SSH connection |
| POST   | `/api/ssh/execute`            | Execute a remote command    |
| POST   | `/api/ssh/test/:id`           | Test an SSH connection      |
| DELETE | `/api/ssh/connections/:id`    | Delete a connection         |
| GET    | `/api/port-forward/`          | List all port forwards      |
| POST   | `/api/port-forward/`          | Create a port forward       |
| POST   | `/api/port-forward/:id/start` | Start forwarding            |
| POST   | `/api/port-forward/:id/stop`  | Stop forwarding             |
| DELETE | `/api/port-forward/:id`       | Delete a forward            |

## CLI Commands

SSH and port forward CLI commands are built into the `vibe` CLI:

```bash
vibe ssh list                       # List saved connections
vibe ssh add --name my-server ...   # Add a connection
vibe ssh test -i <id>               # Test connectivity
vibe ssh exec -i <id> -c "uptime"   # Run remote command

vibe forward list                   # List port forwards
vibe forward create --local 5432 --remote-host db --remote-port 5432 --server my-server
vibe forward start -i <id>          # Start forwarding
vibe forward stop -i <id>           # Stop forwarding
```

## Requirements

- VibeControls Agent >= 1.1.0
- Node.js >= 18.0.0

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## Credits

This plugin builds on the following upstream open-source projects. All trademarks and copyrights remain with their respective owners.

- **OpenSSH** — <https://www.openssh.com/>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
