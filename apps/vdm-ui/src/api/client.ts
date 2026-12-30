import { tr } from "@/lib/i18n";

let csrfToken: string | null = null;

/** A node that hangs must not leave a page (and one of the browser's six connections) waiting for ever. */
const GET_TIMEOUT_MS = 45_000;

/** Failed call, with the HTTP status (0: the VDM itself did not answer). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

/** Sent when a call finds the session gone, so the app can go back to the login page. */
export const SESSION_EXPIRED_EVENT = "vdm-session-expired";

function reportMutationError(method: string, message: string) {
  if (method !== "GET") window.dispatchEvent(new CustomEvent("vdm-api-error", { detail: message }));
}

function errorMessage(body: unknown, status: number): string {
  const raw = (body as { error?: unknown } | null)?.error;
  if (typeof raw === "string" && raw) return raw;
  if (Array.isArray(raw)) {
    return raw.map((i) => (i && typeof i === "object" && "message" in i
      ? `${Array.isArray((i as { path?: unknown[] }).path) ? (i as { path: unknown[] }).path.join(".") + ": " : ""}${(i as { message?: unknown }).message ?? JSON.stringify(i)}`
      : typeof i === "string" ? i : JSON.stringify(i))).join("; ") || `HTTP ${status}`;
  }
  return raw ? JSON.stringify(raw) : `HTTP ${status}`;
}

/** The server answers "Missing csrf secret" / "Invalid csrf token": the token is to be fetched again. */
function isCsrfError(status: number, body: unknown): boolean {
  return status === 403 && /csrf/i.test(errorMessage(body, status));
}

function fail(method: string, path: string, status: number, body: unknown): never {
  const message = errorMessage(body, status);
  if (status === 401 && !path.startsWith("/api/vdm/auth/")) {
    csrfToken = null;
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
  } else {
    reportMutationError(method, message);
  }
  throw new ApiError(message, status);
}

function unreachable(method: string, error: unknown): never {
  const timedOut = error instanceof DOMException && error.name === "TimeoutError";
  const message = timedOut ? tr("The VDM took too long to answer") : tr("The VDM cannot be reached (network error)");
  reportMutationError(method, message);
  throw new ApiError(message, 0);
}

async function fetchCsrf() {
  const res = await fetch("/api/vdm/auth/csrf", { credentials: "include" }).catch((error) => unreachable("GET", error));
  const data = await res.json().catch(() => ({})) as { token?: string };
  if (!res.ok || !data.token) throw new ApiError(errorMessage(data, res.status), res.status);
  csrfToken = data.token;
}

async function request<T>(method: string, path: string, body?: unknown, csrfRetry = true): Promise<T> {
  if (method !== "GET" && !csrfToken) await fetchCsrf();

  const headers: Record<string, string> = {};
  if (csrfToken && method !== "GET") headers["X-CSRF-Token"] = csrfToken;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(path, {
    method,
    headers,
    credentials: "include",
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: method === "GET" ? AbortSignal.timeout(GET_TIMEOUT_MS) : undefined,
  }).catch((error) => unreachable(method, error));

  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: res.statusText }));
    // Refresh the token and replay once. Retrying unconditionally turned an
    // expired session into an infinite request loop against the server.
    if (isCsrfError(res.status, data) && csrfRetry) {
      csrfToken = null;
      return request(method, path, body, false);
    }
    return fail(method, path, res.status, data);
  }

  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export interface UploadOptions {
  /** 0–100, while the browser sends the file. */
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

/** XMLHttpRequest, because fetch() reports no upload progress. */
async function upload<T>(path: string, form: FormData, options: UploadOptions = {}, csrfRetry = true): Promise<T> {
  if (!csrfToken) await fetchCsrf();
  const { status, body } = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.withCredentials = true;
    if (csrfToken) xhr.setRequestHeader("X-CSRF-Token", csrfToken);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) options.onProgress?.(Math.floor(e.loaded / e.total * 100)); };
    xhr.onload = () => {
      let parsed: unknown = {};
      try { parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {}; } catch { parsed = { error: xhr.statusText }; }
      resolve({ status: xhr.status, body: parsed });
    };
    xhr.onerror = () => reject(new TypeError(tr("Network error")));
    xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    if (options.signal?.aborted) { reject(new DOMException("Upload cancelled", "AbortError")); return; }
    options.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(form);
  }).catch((error) => {
    if (error instanceof DOMException && error.name === "AbortError") throw new ApiError(tr("Upload cancelled"), 0);
    return unreachable("POST", error);
  });
  if (status < 200 || status >= 300) {
    if (isCsrfError(status, body) && csrfRetry) {
      csrfToken = null;
      return upload<T>(path, form, options, false);
    }
    return fail("POST", path, status, body);
  }
  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body?: unknown) => request<T>("POST", path, body),
  put: <T>(path: string, body?: unknown) => request<T>("PUT", path, body),
  delete: <T>(path: string) => request<T>("DELETE", path),
  /** Multipart upload (FormData). Returns the parsed JSON body. */
  upload,
};
