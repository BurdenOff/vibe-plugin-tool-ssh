/**
 * The local OpenSSH client programs this plugin starts (BOFF-36198).
 *
 * Most of the plugin talks SSH through the ssh2 library and needs no local
 * program. Two features start the OpenSSH client on the agent's machine:
 * the remote terminal (`ssh -N -L` port forward) and the direct agent
 * transfer (`scp`). Linux and macOS ship them; Windows 10, 11 and Server
 * 2019 or newer ship them as the optional "OpenSSH Client" feature, which is
 * on by default but can be removed. When a program is missing, the person
 * gets a reason that names it and how to add it, instead of a spawn error.
 */

export type OpenSshProgram = "ssh" | "scp";

/** Where a program is found on PATH, or null. Injected in tests. */
export type WhichFn = (program: string) => string | null;

const defaultWhich: WhichFn = (program) => Bun.which(program);

/** How to install the OpenSSH client on `platform`. */
export function openSshInstallHint(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return "Add the Windows feature OpenSSH Client (Settings > System > Optional features, or in an administrator PowerShell: Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0), then try again.";
  }
  if (platform === "darwin") {
    return "macOS includes the OpenSSH client; check that /usr/bin is on the agent's PATH, then try again.";
  }
  return "Install the OpenSSH client (for example: sudo apt-get install -y openssh-client), then try again.";
}

/**
 * The reason a feature cannot run because `program` is missing, or null
 * when it is on PATH.
 */
export function missingOpenSshReason(
  program: OpenSshProgram,
  which: WhichFn = defaultWhich,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (which(program)) return null;
  return `The OpenSSH client program '${program}' was not found on this agent's machine. ${openSshInstallHint(platform)}`;
}
