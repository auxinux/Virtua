/**
 * Runner socket protocol parsing (audit B19). A line that is valid JSON but
 * not a request object — `null`, a number, an array, `{}` — used to throw a
 * TypeError (`req.id` of null) inside the socket's data handler.
 */

export interface ParsedRunnerRequest {
  /** Echoed back unchanged (the API sends a UUID string). */
  id: string | number;
  action: string;
  params: unknown;
}

/** Largest pending (newline-less) input kept per connection. */
export const MAX_PENDING_BYTES = 64 * 1024 * 1024;

export type ParseResult =
  | { ok: true; request: ParsedRunnerRequest }
  | { ok: false; id?: string | number; error: string };

export function parseRunnerRequestLine(line: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { ok: false, error: "Invalid JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Request must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const id = (typeof obj.id === "string" && obj.id.length > 0 && obj.id.length <= 256) || (typeof obj.id === "number" && Number.isFinite(obj.id))
    ? obj.id as string | number
    : undefined;
  if (id === undefined) return { ok: false, error: "Request id missing or invalid" };
  if (typeof obj.action !== "string" || !/^[a-z0-9_]{1,128}$/.test(obj.action)) {
    return { ok: false, id, error: "Request action missing or invalid" };
  }
  const params = obj.params === undefined || obj.params === null ? {} : obj.params;
  if (typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, id, error: "Request params must be an object" };
  }
  return { ok: true, request: { id, action: obj.action, params } };
}
