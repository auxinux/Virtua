/** What a failed request means for the session, whatever the server. */

/** The server says the stored credentials are no longer valid: sign in again. */
export class AuthRequiredError extends Error {
  readonly name = "AuthRequiredError";
}

/**
 * The server did not answer, or not usefully (network, 5xx, 429, keychain
 * locked…). The session is intact: keep it, show it, try again.
 */
export class UnreachableError extends Error {
  readonly name = "UnreachableError";
  constructor(
    message: string,
    /**
     * `connect`: nothing was sent. `network`, `timeout`: the request may have
     * been processed. `refused`: the server answers but not to us for now.
     */
    readonly reason: "connect" | "network" | "timeout" | "server" | "busy" | "refused" = "network",
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** Local mode without a usable QEMU: the setup page takes over. */
export class SetupRequiredError extends Error {
  readonly name = "SetupRequiredError";
}

export function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Tauri commands reject with plain strings: `instanceof Error` lost their text. */
export function errorText(error: unknown, fallback = "Erreur inconnue") {
  if (error instanceof Error) return error.message || fallback;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return (error as { message: string }).message;
  return fallback;
}
