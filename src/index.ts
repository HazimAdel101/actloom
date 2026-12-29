import { Hono } from "hono";
import { accountFromProps, auth, makeProvider, originFor, type AuthEnv } from "./auth";
import { productName } from "./brand";
import { first, Problem, run, type Env } from "./db";
import { lookupToken } from "./data";
import { handleMcp } from "./mcp";
import { processNotifications, telegramWebhook } from "./notifications";
import { problemBody } from "./operations";
import { processSeries } from "./recurring";
import { rest } from "./rest";
import { openApi } from "./openapi";

const publicApp = new Hono<{ Bindings: AuthEnv }>();
publicApp.get("/health", async c => {
  await first(c.env, "SELECT 1 FROM accounts LIMIT 1");
  return c.json({ status: "ok" });
});
publicApp.get("/openapi.json", c => c.json(openApi(new URL(c.req.url).origin)));
publicApp.post("/telegram/webhook", c => telegramWebhook(c.req.raw, c.env));
publicApp.route("/", auth);
publicApp.onError(error => failure(error));
function failure(error: unknown) {
  const out = problemBody(error);
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (out.status === 429) headers.set("Retry-After", "60");
  return Response.json(out.body, { status: out.status, headers });
}
function noSession(origin: string) {
  return Response.json({ ok: false, error: { code: "invalid_token", message: `Sign in again to access ${productName}.` } }, {
    status: 401, headers: { "Cache-Control": "no-store",
      "WWW-Authenticate": 'Bearer error="invalid_token", resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"' },
  });
}
export async function scheduled(env: Env, now: number) {
  let hadError = 0;
  try { await processSeries(env, now); } catch { hadError = 1; console.warn("Recurring work deferred"); }
  try { await processNotifications(env, now); } catch { hadError = 1; console.warn("Notification work deferred"); }
  try {
    await run(env, `INSERT INTO scheduler_health VALUES(1,?,?) ON CONFLICT(id) DO UPDATE
      SET last_run_at=excluded.last_run_at,had_error=excluded.had_error WHERE scheduler_health.last_run_at<=excluded.last_run_at`,
    now, hadError);
  } catch { console.warn("Could not record scheduled invocation"); }
  if (new Date(now).getUTCMinutes() === 0) {
    const cleanup = await Promise.allSettled([
      run(env, "DELETE FROM requests WHERE rowid IN (SELECT rowid FROM requests WHERE expires_at<=? LIMIT 100)", now),
      run(env, "DELETE FROM personal_tokens WHERE rowid IN (SELECT rowid FROM personal_tokens WHERE expires_at<=? LIMIT 50)", now),
    ]);
    if (cleanup.some(result => result.status === "rejected")) console.warn("Scheduled cleanup deferred");
  }
}
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    try {
      const path = new URL(request.url).pathname;
      const origin = originFor(request, env);
      const incoming = request.headers.get("Origin");
      if (path.startsWith("/mcp") && incoming && incoming !== origin) throw new Problem(403, "origin_denied", "This Origin is not allowed.");
      if (request.method === "POST" || request.method === "PATCH" || request.method === "DELETE") {
        const length = Number(request.headers.get("content-length"));
        if (length > 262144) throw new Problem(413, "body_too_large", "Request exceeds the size limit.");
      }
      if (path === "/oauth/register" || path === "/oauth/token" || path === "/authorize" || path.startsWith("/auth/") ||
          path.startsWith("/mcp")) {
        const key = (request.headers.get("CF-Connecting-IP") ?? "local") + ":" +
          (path.startsWith("/mcp") ? "resource" : path);
        if (!(await env.PUBLIC_RATE.limit({ key })).success) throw new Problem(429, "rate_limited", "Too many requests. Retry in a minute.");
      }
      const provider = makeProvider(origin, {
        defaultHandler: { fetch: (req, bindings, context) => publicApp.fetch(req, bindings as AuthEnv, context) },
        resolveExternalToken: async ({ token, env }) => {
          const props = await lookupToken(env, token);
          return props ? { props, audience: origin + "/mcp" } : null;
        },
        apiHandler: { async fetch(req, bindings, context) {
          const account = await accountFromProps(bindings, (context as ExecutionContext & { props?: unknown }).props);
          if (!account) return noSession(origin);
          if (!(await bindings.USER_RATE.limit({ key: account.id })).success) throw new Problem(429, "rate_limited", "Too many requests. Retry in a minute.");
          const session = { env: bindings, account, now: Date.now(), token: req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") };
          if (path === "/mcp") return handleMcp(req, session, origin);
          return rest(req, session);
        } },
      });
      return await provider.fetch(request, env, ctx);
    } catch (error) { return failure(error); }
  },
  scheduled(event, env, ctx) { ctx.waitUntil(scheduled(env, event.scheduledTime)); },
} satisfies ExportedHandler<Env>;
