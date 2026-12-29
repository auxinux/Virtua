/**
 * Rules shared by the console WebSockets: who may keep one open, and what
 * environment a shell started for it receives.
 */

export interface ConsoleHolder {
  kind: string;
  userId: number;
  target?: string;
  /** Set for consoles opened by a Virtua Desktop. */
  deviceId?: string;
}

export interface ConsoleAccessLookups {
  user: (userId: number) => { role: string; suspended: number } | undefined;
  hasConsole: (userId: number, role: string, type: "vm" | "lxc" | "docker", target: string) => boolean;
  deviceRevoked: (deviceId: string) => boolean;
}

function consoleResourceType(kind: string): "vm" | "lxc" | "docker" | null {
  const base = kind.replace(/^remote-/, "");
  if (base.startsWith("vm-")) return "vm";
  if (base.startsWith("lxc-")) return "lxc";
  if (base.startsWith("docker-")) return "docker";
  return null;
}

/**
 * Checked when the ticket is consumed, then regularly while the console is
 * open: a console lasts for hours, long after an account is suspended, demoted
 * or loses its rights on the machine. userId 0 = issued through the node token
 * (VDM / peer node), which does its own check.
 */
export function consoleStillAllowed(ticket: ConsoleHolder, lookups: ConsoleAccessLookups): boolean {
  if (ticket.userId === 0) return true;
  const user = lookups.user(ticket.userId);
  if (!user || user.suspended) return false;
  if (ticket.deviceId && lookups.deviceRevoked(ticket.deviceId)) return false;
  const type = consoleResourceType(ticket.kind);
  if (!type) return user.role === "ADMIN";
  return !!ticket.target && lookups.hasConsole(ticket.userId, user.role, type, ticket.target);
}

const SHELL_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z]+|TZ|XDG_RUNTIME_DIR)$/;

/**
 * Environment of a console shell. The API's own holds its session secret, and
 * lxc-attach hands its environment to the container: `env` in any LXC console
 * printed it.
 */
export function shellEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const kept = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && SHELL_ENV.test(entry[0]));
  return { ...Object.fromEntries(kept), TERM: "xterm-256color" };
}
