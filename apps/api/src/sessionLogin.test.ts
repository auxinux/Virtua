import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifySession from "@fastify/session";
import fastifyCsrf from "@fastify/csrf-protection";
import { BoundedSessionStore } from "./sessionStore.js";

declare module "@fastify/session" {
  interface FastifySessionObject {
    userId?: number;
  }
}

/**
 * Sign-in regenerates the session id (no fixation) but keeps the CSRF secret:
 * the token the page fetched before signing in must stay valid, otherwise the
 * first action after login fails (same plugin setup as server.ts).
 */
async function buildApp() {
  const app = Fastify();
  await app.register(fastifyCookie);
  await app.register(fastifySession, {
    secret: "x".repeat(40),
    cookie: { secure: false, httpOnly: true, sameSite: "strict", maxAge: 60_000 },
    saveUninitialized: false,
    store: new BoundedSessionStore({ now: () => Date.now() }),
  });
  await app.register(fastifyCsrf, { sessionPlugin: "@fastify/session" });
  app.addHook("preHandler", async (req, reply) => {
    if (req.method === "GET") return;
    await app.csrfProtection(req, reply, () => {});
  });
  app.get("/csrf", async (_req, reply) => ({ token: await reply.generateCsrf() }));
  app.post("/login", async (req) => {
    await req.session.regenerate(["_csrf"]);
    req.session.userId = 1;
    await req.session.save();
    return { ok: true };
  });
  app.post("/action", async (req) => ({ userId: req.session.userId ?? null }));
  return app;
}

// After a regeneration the reply clears the old cookie then sets the new one:
// like a browser, keep the last non-empty value.
function sessionCookie(res: { cookies: Array<{ name: string; value: string }> }) {
  const c = res.cookies.filter((cookie) => cookie.name === "sessionId" && cookie.value).pop();
  return c ? `sessionId=${c.value}` : "";
}

describe("login session regeneration", () => {
  it("changes the session id and keeps the CSRF token valid", async () => {
    const app = await buildApp();
    const csrf = await app.inject({ method: "GET", url: "/csrf" });
    const before = sessionCookie(csrf);
    const { token } = csrf.json() as { token: string };

    const login = await app.inject({ method: "POST", url: "/login", headers: { cookie: before, "x-csrf-token": token } });
    expect(login.statusCode).toBe(200);
    const after = sessionCookie(login);
    expect(after).not.toBe("");
    expect(after).not.toBe(before);

    const action = await app.inject({ method: "POST", url: "/action", headers: { cookie: after, "x-csrf-token": token } });
    expect(action.statusCode).toBe(200);
    expect(action.json()).toEqual({ userId: 1 });

    // The pre-login (fixated) id never becomes authenticated.
    const old = await app.inject({ method: "POST", url: "/action", headers: { cookie: before, "x-csrf-token": token } });
    expect(old.statusCode === 200 ? old.json() : { userId: null }).toEqual({ userId: null });
    await app.close();
  });
});
