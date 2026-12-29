/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, createExecutionContext, type D1Migration } from "cloudflare:test";
import { env as runtimeEnv } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as oauth from "oauth4webapi";
import worker, { scheduled } from "../src/index";
import { auth, persistGoogleAccount, type AuthEnv } from "../src/auth";
import { createToken } from "../src/data";
import { first, type Env, type Session } from "../src/db";
import { operationByName, problemBody } from "../src/operations";
import { nextDate } from "../src/recurring";
import { deadline, localDate, zonedTime } from "../src/schema";

const env = runtimeEnv as unknown as Env & { MIGRATIONS: D1Migration[] };
const origin = "http://localhost:8787";
const identity = { ...env, ALLOW_SIGNUPS: "true", GOOGLE_CLIENT_ID: "testGoogleClient", GOOGLE_CLIENT_SECRET: "testGoogleSecret" };
beforeAll(async () => { await applyD1Migrations(env.DB, env.MIGRATIONS); });
afterEach(() => vi.unstubAllGlobals());
const account = async (at = Date.now(), bindings: Env = identity): Promise<Session> =>
  ({ env: bindings, now: at, account: await persistGoogleAccount(bindings, crypto.randomUUID(), crypto.randomUUID() + "@example.test", true) });
const op = <T = any>(s: Session, name: string, data: unknown = {}) =>
  operationByName.get(name)!.invoke(s, data) as Promise<T>;
const request = (path: string, init?: RequestInit, bindings: Env = identity) =>
  Promise.resolve(worker.fetch(new Request(origin + path, init), bindings, createExecutionContext()));
const json = (path: string, data: unknown, token?: string) =>
  request(path, { method: "POST", headers: {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    ...(token ? { Authorization: "Bearer " + token } : {}),
  }, body: JSON.stringify(data) });
const cookie = (response: Response) => (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie().map(item => item.split(";")[0]).filter(item => !item.endsWith("=")).join("; ");
const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

describe("OAuth and transports", () => {
  it("serves OAuth discovery and protects MCP and REST", async () => {
    const protectedResource = await request("/.well-known/oauth-protected-resource/mcp");
    expect(await protectedResource.json()).toMatchObject({
      resource: origin + "/mcp", authorization_servers: [origin], resource_name: "Actloom",
    });
    const server = await (await request("/.well-known/oauth-authorization-server")).json();
    expect(server).toMatchObject({ issuer: origin, registration_endpoint: origin + "/oauth/register",
      code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true });
    const rejected = await json("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
    expect((await request("/mcp/api/v1/tasks")).status).toBe(401);
    expect((await request("/mcp", { headers: { Origin: "https://example.test" } })).status).toBe(403);
    expect((await request("/health")).status).toBe(200);
    const api = await request("/openapi.json");
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ info: { title: "Actloom API", summary: "Turn conversations into action." }, servers: [{ url: origin }] });
  });

  it("registers a client, authorizes through Google OIDC, refreshes and revokes", async () => {
    const redirect = "https://assistant.example.test/callback";
    const registration = await json("/oauth/register", {
      client_name: "Integration test", redirect_uris: [redirect], token_endpoint_auth_method: "none",
      response_types: ["code"], grant_types: ["authorization_code", "refresh_token"],
    });
    expect(registration.status, await registration.clone().text()).toBe(201);
    const client = await registration.json<{ client_id: string }>();
    const verifier = oauth.generateRandomCodeVerifier();
    const query = new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirect, response_type: "code", scope: "tasks:manage offline_access",
      state: "mcp-test-state", code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256", resource: origin + "/mcp",
    });
    const consent = await request("/authorize?" + query);
    expect(consent.status, await consent.clone().text()).toBe(200);
    expect(consent.headers.get("referrer-policy")).toBe("no-referrer");
    expect(consent.headers.get("content-security-policy")?.split("; ")).toContain(
      "form-action 'self' https://accounts.google.com https://assistant.example.test",
    );
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("<h1>Connect Actloom</h1>");
    expect(consentHtml).toContain('href="/brand/auth.css"');
    expect(consentHtml).toContain('src="/brand/actloom-logo-dark.png"');
    expect(consentHtml).toContain('method="post" action="/authorize"');
    const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1];
    expect(handle).toBeTruthy();
    const submit = (headers: HeadersInit) => request("/authorize", {
      method: "POST", headers, body: new URLSearchParams({ handle: handle!, decision: "allow" }),
    });
    const browserHeaders = { Origin: "null", "Sec-Fetch-Site": "same-origin" };
    const sessionCookie = { Cookie: cookie(consent) };
    const foreignOrigin = await submit({ ...sessionCookie, Origin: "https://foreign.example.test" });
    expect(foreignOrigin.status).toBe(403);
    expect((await submit({ ...browserHeaders, ...sessionCookie, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await submit(browserHeaders)).status).toBe(400);
    const googleRedirect = await submit({ ...browserHeaders, ...sessionCookie });
    expect(googleRedirect.status, await googleRedirect.clone().text()).toBe(302);
    expect((await submit({ ...browserHeaders, ...sessionCookie })).status).toBe(400);
    const googleUrl = new URL(googleRedirect.headers.get("location")!);
    expect(googleUrl.origin).toBe("https://accounts.google.com");
    const subject = crypto.randomUUID();
    const keys = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "test-identity-key", alg: "RS256", use: "sig" };
    const fakeGoogle = vi.fn(async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
      if (target !== "https://oauth2.googleapis.com/token") throw new Error("Unexpected outbound request " + target);
      const now = Math.floor(Date.now() / 1000);
      const unsigned = encode({ alg: "RS256", kid: jwk.kid }) + "." +
        encode({ iss: "https://accounts.google.com", sub: subject, aud: identity.GOOGLE_CLIENT_ID, exp: now + 3600, iat: now,
          nonce: googleUrl.searchParams.get("nonce"), email: "oidc@example.test", email_verified: true });
      const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(unsigned)));
      const token = unsigned + "." + btoa(String.fromCharCode(...signature)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
      return Response.json({ access_token: "google-fixture", token_type: "Bearer", id_token: token });
    });
    vi.stubGlobal("fetch", fakeGoogle);
    const callback = "/auth/google/callback?state=" + googleUrl.searchParams.get("state") + "&code=test-google-code";
    const unboundCallback = await request(callback);
    expect(unboundCallback.status).toBe(400);
    expect(await unboundCallback.text()).not.toContain("Diagnostic stage");
    const returned = await request(callback, { headers: { Cookie: cookie(googleRedirect) } });
    expect(returned.status, await returned.clone().text()).toBe(302);
    expect((await request(callback, { headers: { Cookie: cookie(googleRedirect) } })).status).toBe(400);
    expect(fakeGoogle).toHaveBeenCalledTimes(2);
    const clientUrl = new URL(returned.headers.get("location")!);
    expect(clientUrl.searchParams.get("state")).toBe("mcp-test-state");
    expect(clientUrl.searchParams.get("iss")).toBe(origin);
    const token = (parameters: Record<string, string>) => request("/oauth/token", { method: "POST",
      body: new URLSearchParams({ client_id: client.client_id, resource: origin + "/mcp", ...parameters }) });
    const issued = await token({ grant_type: "authorization_code", code: clientUrl.searchParams.get("code")!,
      redirect_uri: redirect, code_verifier: verifier });
    expect(issued.status, await issued.clone().text()).toBe(200);
    const tokens = await issued.json<{ access_token: string; refresh_token: string }>();
    const initialized = await json("/mcp", { jsonrpc: "2.0", method: "initialize", id: 1,
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } }, tokens.access_token);
    expect(initialized.status, await initialized.clone().text()).toBe(200);
    expect(await initialized.json()).toMatchObject({ result: { serverInfo: {
      name: "actloom", title: "Actloom", description: expect.stringContaining("AI-connected productivity platform"),
      icons: [{ src: origin + "/brand/actloom-icon.png", mimeType: "image/png", sizes: ["192x192"] }],
    } } });
    const listed = await json("/mcp", { jsonrpc: "2.0", method: "tools/list", id: 2 }, tokens.access_token);
    expect(await listed.json()).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "create_task" })]) } });
    const called = await json("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 3,
      params: { name: "create_task", arguments: { task: { title: "اتصل بأحمد" }, idempotencyKey: "oidc-create" } } }, tokens.access_token);
    expect(await called.json()).toMatchObject({ result: { isError: false, structuredContent: { ok: true, data: { title: "اتصل بأحمد" } } } });
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const renewed = await refreshed.json<{ access_token: string; refresh_token: string }>();
    expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
    expect(await (await request("/mcp/api/v1/tasks", { headers: { Authorization: "Bearer " + renewed.access_token } })).json()).toMatchObject({
      ok: true, data: { items: [{ title: "اتصل بأحمد" }] },
    });
    const revoked = await request("/oauth/token", { method: "POST", body: new URLSearchParams({
      client_id: client.client_id, token: renewed.refresh_token, token_type_hint: "refresh_token",
    }) });
    expect(revoked.status).toBe(200);
    expect((await token({ grant_type: "refresh_token", refresh_token: renewed.refresh_token })).status).toBe(400);

    const denyConsent = await request("/authorize?" + query);
    const denyHandle = /name="handle" value="([^"]+)"/.exec(await denyConsent.text())?.[1];
    expect(denyHandle).toBeTruthy();
    const denied = await request("/authorize", {
      method: "POST", headers: { ...browserHeaders, Cookie: cookie(denyConsent) },
      body: new URLSearchParams({ handle: denyHandle!, decision: "deny" }),
    });
    expect(denied.status).toBe(302);
    const deniedUrl = new URL(denied.headers.get("location")!);
    expect(deniedUrl.origin + deniedUrl.pathname).toBe(redirect);
    expect(deniedUrl.searchParams.get("error")).toBe("access_denied");
    expect(deniedUrl.searchParams.get("state")).toBe("mcp-test-state");
  });

  it.each([
    { scenario: "missing transaction", stage: "restore_oauth_transaction" },
    { scenario: "transport failure", stage: "exchange_google_token" },
    { scenario: "rejected client", stage: "exchange_google_token", status: 401, reason: "invalid_client", category: "invalid_client" },
    { scenario: "rejected grant", stage: "exchange_google_token", status: 400, reason: "invalid_grant", category: "invalid_grant" },
    { scenario: "unrecognized reason", stage: "exchange_google_token", status: 400, reason: "fixture-private-reason", category: "other_token_response" },
    { scenario: "non-JSON rejection", stage: "exchange_google_token", status: 503, category: "other_token_response" },
    { scenario: "authentication challenge", stage: "exchange_google_token", status: 401, challenge: true, category: "invalid_client" },
    { scenario: "malformed success", stage: "validate_google_identity", status: 200, reason: "invalid_client" },
  ])("only exposes fixed diagnostics for $scenario", async ({ stage, status, reason, challenge, category }) => {
    const privateDetail = "private-diagnostic-test-value";
    const privateFailure = new Error(privateDetail);
    privateFailure.name = privateDetail;
    const privateFields = {
      error_description: privateDetail, client_secret: "fixture-private-secret", email: "fixture-private-identity",
      access_token: "fixture-private-access-token", id_token: "fixture-private-id-token", code: "fixture-private-code",
    };
    const provider = {
      async finishUpstream() {
        if (stage === "restore_oauth_transaction") throw privateFailure;
        return { request: {}, data: { verifier: "v".repeat(43), nonce: "fixture-nonce" }, headers: new Headers() };
      },
    } as unknown as AuthEnv["OAUTH_PROVIDER"];
    const mockFetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => {
      if (status === undefined) throw privateFailure;
      if (status === 503) return new Response(privateDetail, { status });
      const headers = challenge ? { "WWW-Authenticate": 'Bearer error="invalid_client", error_description="' + privateDetail + '"' } : undefined;
      return Response.json({ ...privateFields, error: reason, token_type: "Bearer" }, { status, headers });
    });
    vi.stubGlobal("fetch", mockFetch);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await auth.request(origin + "/auth/google/callback?code=fixture-code&state=fixture-state",
        undefined, { ...identity, OAUTH_PROVIDER: provider });
      expect(response.status).toBe(502);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const page = await response.text();
      expect(Array.from(page.matchAll(/<code>([^<]+)<\/code>/g), match => match[1])).toEqual(category ? [stage, category] : [stage]);
      const hidden = [...Object.values(privateFields), "fixture-private-reason", "fixture-code", "fixture-state"];
      const output = page + Array.from(response.headers.values()).join(" ");
      expect(hidden.some(value => output.includes(value))).toBe(false);
      expect(errorLog.mock.calls).toHaveLength(0);
      expect(mockFetch.mock.calls).toHaveLength(stage === "restore_oauth_transaction" ? 0 : 1);
      if (stage !== "restore_oauth_transaction") {
        const exchange = mockFetch.mock.calls[0][1];
        expect(exchange?.method).toBe("POST");
        const form = exchange?.body as URLSearchParams;
        expect(Array.from(form.keys()).sort()).toEqual(["client_id", "client_secret", "code", "code_verifier", "grant_type", "redirect_uri"]);
      }
    } finally {
      errorLog.mockRestore();
    }
  });

  it("enforces owner-only sign-in, bearer isolation, validation, and revocation", async () => {
    await expect(persistGoogleAccount({ ...env, OWNER_EMAIL: "owner@example.test" }, "intruder", "intruder@example.test", true)).rejects.toMatchObject({ status: 403 });
    await expect(persistGoogleAccount(identity, "unverified", "owner@example.test", false)).rejects.toMatchObject({ status: 403 });
    const owner = await account();
    const other = await account();
    const record = await op(owner, "create_task", { task: { title: "Private task" } });
    const credential = await createToken(other, "Integration", 2);
    expect((await request("/mcp/api/v1/tasks/" + record.id, { headers: { Authorization: "Bearer " + credential.token } })).status).toBe(404);
    expect((await json("/mcp/api/v1/tasks", { task: { title: "x" }, injected: true }, credential.token)).status).toBe(400);
    await op(other, "revoke_account_sessions", { confirm: true });
    expect((await request("/mcp/api/v1/tasks", { headers: { Authorization: "Bearer " + credential.token } })).status).toBe(401);
    expect(problemBody(new Error("D1 daily rows quota exceeded"))).toMatchObject({ status: 503, body: { error: { code: "capacity_limited" } } });
  });
});

describe("D1 task flows", () => {
  it("uses idempotency, project progress, nested tasks, cycle constraints, and undo", async () => {
    const s = await account();
    const project = await op(s, "create_project", { name: "Sparksoft" });
    const input = { task: { title: "Call Ahmed", projectId: project.id, notes: "ملاحظات", tags: ["عميل"] }, idempotencyKey: "call-ahmed" };
    const [a, b] = await Promise.all([op(s, "create_task", input), op(s, "create_task", input)]);
    expect(a.id).toBe(b.id);
    const sub = await op(s, "create_subtask", { parentId: a.id, task: { title: "Prepare notes" }, idempotencyKey: "prepare-notes" });
    await op(s, "manage_task_dependencies", { id: a.id, prerequisiteId: sub.id, action: "add" });
    await expect(op(s, "manage_task_dependencies", { id: sub.id, prerequisiteId: a.id, action: "add" })).rejects.toThrow("Dependency cycle");
    await expect(op(s, "update_task", { task: { id: a.id }, patch: { parentId: sub.id } })).rejects.toThrow("Parent cycle");
    expect((await op(s, "list_tasks", { query: "AHMED", tags: ["عميل"] })).items[0]).toMatchObject({ id: a.id, blocked: true });
    await op(s, "complete_task", { task: { id: a.id } });
    expect(await op(s, "get_project_progress", { id: project.id })).toMatchObject({ completed: 1, progressPercent: 100 });
    await op(s, "undo_last_change");
    expect(await op(s, "get_task", { id: a.id })).toMatchObject({ status: "Inbox", notes: "ملاحظات" });
    await op(s, "delete_task", { task: { id: a.id }, confirm: true });
    expect((await op(s, "list_tasks")).items).toHaveLength(1);
    await op(s, "restore_task", { task: { id: a.id } });
    expect((await op(s, "list_tasks")).items).toHaveLength(2);
    await op(s, "create_task", { task: { title: "Call Ahmed" } });
    await expect(op(s, "complete_task", { task: { title: "Call Ahmed" } })).rejects.toMatchObject({ status: 409 });
  });

  it("preserves Arabic CSV and JSON and computes timezone-aware analytics", async () => {
    const now = Date.parse("2026-04-25T08:30:00Z");
    const s = await account(now);
    await op(s, "update_user_preferences", { timezone: "Africa/Cairo", language: "ar" });
    s.account = (await first(s.env, "SELECT * FROM accounts WHERE id=?", s.account.id))!;
    const created = await op(s, "create_task", { task: { title: 'شراء "هدية", غداً', dueDate: "2026-04-25", dueTime: "13:00",
      description: "سطر 1\nسطر 2", estimateMinutes: 30, actualMinutes: 20 } });
    await op(s, "complete_task", { task: { id: created.id } });
    const range = { from: "2026-04-25", to: "2026-04-25" };
    expect(await op(s, "get_productivity_summary", range)).toMatchObject({ total: 1, completed: 1, onTimeCompletionRatePercent: 100, actualMinutes: 20 });
    expect(await op(s, "get_completion_statistics", { range, group: "day" })).toMatchObject({ items: [{ period: range.from, completed: 1 }] });
    const backup = await op(s, "export_tasks", { format: "csv" });
    const target = await account(now);
    await op(target, "import_tasks", { format: "csv", data: backup.csv, idempotencyKey: "import-csv" });
    expect((await op(target, "list_tasks", { query: "هدية" })).items).toHaveLength(1);
    const jsonBackup = await op(s, "export_tasks", { format: "json" });
    await op(target, "import_tasks", { format: "json", data: jsonBackup.items, idempotencyKey: "import-json" });
    expect((await op(target, "list_tasks", { status: "Completed" })).items).toHaveLength(2);
    expect(await op(s, "export_account_data", { section: "activity" })).toMatchObject({ items: expect.any(Array) });
    expect(await op(s, "delete_account", { confirm: true, email: s.account.email })).toEqual({ deleted: true });
  });

  it("rolls back stale bulk edits and undoes an entire committed batch", async () => {
    const s = await account();
    const project = await op(s, "create_project", { name: "Release" });
    const { items: [firstTask, secondTask] } = await op(s, "create_tasks", {
      tasks: [{ title: "Review", projectId: project.id }, { title: "Publish", projectId: project.id }], idempotencyKey: "release-batch",
    });
    const changes = [firstTask, secondTask].map(item => ({ id: item.id, revision: 1, patch: { priority: "High" } }));
    await expect(op(s, "bulk_update_tasks", { changes: [changes[0], { ...changes[1], revision: 2 }] })).rejects.toMatchObject({ status: 409 });
    expect((await op(s, "get_task", { id: firstTask.id })).priority).toBe("No Priority");
    await op(s, "bulk_update_tasks", { changes });
    const reversed = await op(s, "undo_last_change");
    expect(reversed.items).toHaveLength(2);
    expect(reversed.items.every((item: { priority: string }) => item.priority === "No Priority")).toBe(true);
    await op(s, "manage_task_dependencies", { id: secondTask.id, prerequisiteId: firstTask.id, action: "add" });
    expect(await op(s, "delete_account", { confirm: true, email: s.account.email })).toEqual({ deleted: true });
    expect(await first(s.env, "SELECT id FROM tasks WHERE user_id=?", s.account.id)).toBeNull();
  });
});

describe("Scheduling", () => {
  it("handles Cairo DST, monthly anchors, and weekday recurrence", () => {
    const skipped = zonedTime("2026-04-24", "00:30", "Africa/Cairo");
    expect(new Date(skipped).toISOString()).toBe("2026-04-23T22:30:00.000Z");
    expect(localDate(deadline("2026-04-24", null, "Africa/Cairo")!, "Africa/Cairo")).toBe("2026-04-25");
    expect(nextDate("2026-01-31", "2026-02-28", { frequency: "monthly", mode: "fixed" })).toBe("2026-03-31");
    expect(nextDate("2026-01-02", "2026-01-02", { frequency: "weekly", mode: "fixed", weekdays: [5] })).toBe("2026-01-09");
  });

  it("materializes fixed and completion-based occurrences once across repeated cron runs", async () => {
    const stamp = Date.parse("2026-01-01T08:00:00Z");
    const s = await account(stamp);
    await op(s, "create_recurring_task", { task: { title: "Fixed", dueDate: "2026-01-01" },
      rule: { frequency: "daily", mode: "fixed" }, idempotencyKey: "fixed-series" });
    const done = await op(s, "create_recurring_task", { task: { title: "After", dueDate: "2026-01-01" },
      rule: { frequency: "daily", mode: "after_completion" }, idempotencyKey: "after-series" });
    await op(s, "complete_task", { task: { id: done.taskId } });
    const next = Date.parse("2026-01-02T00:05:00Z");
    await scheduled(s.env, next);
    await scheduled(s.env, next);
    expect((await op(s, "list_tasks", { recurring: true })).items).toHaveLength(4);
    expect((await op(s, "list_tasks", { status: "Completed" })).items).toHaveLength(1);
  });

  it("materializes a fixed occurrence in time for a reminder before local midnight", async () => {
    const s = await account(Date.parse("2026-01-04T08:00:00Z"));
    await op(s, "update_user_preferences", { defaultReminderMinutes: [180] });
    s.account = (await first(s.env, "SELECT * FROM accounts WHERE id=?", s.account.id))!;
    await op(s, "create_recurring_task", { task: { title: "Early reminder", dueDate: "2026-01-05", dueTime: "02:00" },
      rule: { frequency: "daily", mode: "fixed" }, idempotencyKey: "early-reminder" });
    const tick = Date.parse("2026-01-05T23:00:00Z");
    await scheduled(s.env, tick);
    expect((await op(s, "list_tasks", { from: "2026-01-06", to: "2026-01-06" })).items).toMatchObject([{ title: "Early reminder" }]);
    expect((await op(s, "list_reminders", { view: "deliveries" })).items[0]).toMatchObject({
      status: "unconfigured", scheduledAt: new Date(tick).toISOString(),
    });
    expect(await op(s, "get_system_status")).toMatchObject({ lastCronRunAt: new Date(tick).toISOString(), lastCronHadError: false });
  });

  it("records missing channels, links a private Telegram chat, retries 429 and confirms delivery", async () => {
    const at = Date.now();
    const bindings = { ...identity, TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_BOT_USERNAME: "test_task_bot", TELEGRAM_WEBHOOK_SECRET: "test-webhook" };
    const s = await account(at, bindings);
    await op(s, "create_reminder", { at: new Date(at + 60000).toISOString(), message: "بدون قناة" });
    await scheduled(bindings, at + 120000);
    expect((await op(s, "list_reminders", { view: "deliveries" })).items[0]).toMatchObject({ status: "unconfigured" });
    const link = await op(s, "manage_telegram", { action: "link" });
    expect(link.instruction).toContain("Actloom");
    const code = new URL(link.link).searchParams.get("start");
    const webhook = (secret: string) => request("/telegram/webhook", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret,
      "Content-Type": "application/json" },
      body: JSON.stringify({ message: { chat: { type: "private", id: 321987 }, text: "/start " + code } }) }, bindings);
    expect((await webhook("wrong")).status).toBe(404);
    expect((await webhook("test-webhook")).status).toBe(204);
    s.account = (await first(s.env, "SELECT * FROM accounts WHERE id=?", s.account.id))!;
    expect(s.account.telegram_chat).toBe("321987");
    await op(s, "create_reminder", { at: new Date(at + 180000).toISOString(), message: "Delivery" });
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ok: false, parameters: { retry_after: 10 } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", send);
    await scheduled(bindings, at + 240000);
    await scheduled(bindings, at + 520000);
    await scheduled(bindings, at + 520000);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [, init] of send.mock.calls) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ chat_id: "321987", text: "Actloom\n\nDelivery" });
    }
    expect((await op(s, "list_reminders", { view: "deliveries" })).items[0]).toMatchObject({ status: "sent", attempts: 2 });
  });
});
