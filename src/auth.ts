import {
  AuthorizationError, OAuthError, OAuthProvider, authorizationErrorRedirect,
  type OAuthHelpers, type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import * as oauth from "oauth4webapi";
import { Hono } from "hono";
import { darkLogoPath, iconPath, productName, tagline } from "./brand";
import { first, invalid, Problem, run, type Account, type Env } from "./db";

export type AuthProps = { userId: string; epoch: string; };
export type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };
type GoogleCallbackStage =
  | "callback_setup"
  | "restore_oauth_transaction"
  | "validate_callback"
  | "exchange_google_token"
  | "validate_google_identity"
  | "save_account"
  | "complete_mcp_authorization";
type GoogleTokenFailure = "invalid_client" | "invalid_grant" | "other_token_response";
export const scopes = ["tasks:manage", "offline_access"];
const google: oauth.AuthorizationServer = {
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  token_endpoint: "https://oauth2.googleapis.com/token",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
};
export function authorizedEmail(env: Env, email: string) {
  return env.OWNER_EMAIL ? env.OWNER_EMAIL.trim().toLowerCase() === email.toLowerCase() : env.ALLOW_SIGNUPS === "true";
}
export async function persistGoogleAccount(env: Env, subject: string, email: string, verified: boolean) {
  if (!verified || !authorizedEmail(env, email)) throw new Problem(403, "account_not_allowed", "This Google account is not authorized.");
  const id = "google_" + subject;
  await run(env, `INSERT INTO accounts(id,email,created_at,auth_epoch) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET email=excluded.email WHERE email<>excluded.email`,
  id, email.toLowerCase(), Date.now(), crypto.randomUUID());
  const account = await first<Account>(env, "SELECT * FROM accounts WHERE id=?", id);
  if (!account) throw new Error("Account provisioning failed");
  return account;
}
export async function accountFromProps(env: Env, props: unknown) {
  const identity = props as Partial<AuthProps> | undefined;
  if (!identity?.userId || !identity.epoch) return null;
  const account = await first<Account>(env, "SELECT * FROM accounts WHERE id=? AND auth_epoch=?", identity.userId, identity.epoch);
  return account && authorizedEmail(env, account.email) ? account : null;
}
export function originFor(request: Request, env: Env) {
  const origin = new URL(request.url).origin;
  if (env.PUBLIC_ORIGIN) {
    if (env.PUBLIC_ORIGIN !== origin) throw new Problem(421, "unexpected_origin", "Use the configured service URL.");
    return origin;
  }
  if (["http://localhost", "http://127.0.0.1", "https://localhost"].some(prefix => origin === prefix || origin.startsWith(prefix + ":"))) return origin;
  throw new Problem(503, "setup_required", "Set the canonical PUBLIC_ORIGIN for this deployment.");
}
function safeHtml(value: string) {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return value.replace(/[&<>"']/g, char => entities[char]);
}
function html(title: string, content: string, headers = new Headers(), status = 200, formDestinations: string[] = []) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  const formSources = ["'self'", ...formDestinations].join(" ");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'self'; img-src 'self'; form-action " + formSources + "; frame-ancestors 'none'; base-uri 'none'");
  headers.set("X-Frame-Options", "DENY");
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#F5F8FA">
  <title>${safeHtml(title)} | ${productName}</title>
  <link rel="icon" href="${iconPath}" type="image/png" sizes="192x192">
  <link rel="stylesheet" href="/brand/auth.css">
</head>
<body>
  <div class="auth-shell">
    <header class="brand">
      <img src="${darkLogoPath}" alt="${productName}" width="880" height="207">
      <p>${tagline}</p>
    </header>
    <main class="auth-content">
      <h1>${safeHtml(title)}</h1>
      ${content}
    </main>
  </div>
</body>
</html>`, { headers, status });
}
function googleClient(env: Env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || (!env.OWNER_EMAIL && env.ALLOW_SIGNUPS !== "true")) {
    throw new Problem(503, "setup_required", "Ask the deployment owner to configure Google sign-in.");
  }
  return { client_id: env.GOOGLE_CLIENT_ID };
}
function googleTokenFailure(error: Error): GoogleTokenFailure {
  let reason: string | undefined;
  if (error instanceof oauth.ResponseBodyError) {
    reason = error.error;
  } else if (error instanceof oauth.WWWAuthenticateChallengeError && error.cause.length === 1) {
    reason = error.cause[0].parameters.error;
  }
  return reason === "invalid_client" || reason === "invalid_grant" ? reason : "other_token_response";
}
export const auth = new Hono<{
  Bindings: AuthEnv;
  Variables: { googleCallbackStage?: GoogleCallbackStage; failedGoogleTokenResponse?: true };
}>();
auth.onError((error, c) => {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return Response.redirect(error.redirectTo);
    return html("Authorization failed", "<p>The request expired or could not be validated. Reconnect from your assistant.</p>", undefined, 400);
  }
  if (error instanceof Problem) return html("Sign-in unavailable", "<p>" + safeHtml(error.message) + "</p>", undefined, error.status);
  const stage = c.get("googleCallbackStage");
  if (!stage) console.error("Sign-in failed");
  const tokenDiagnostic = c.get("failedGoogleTokenResponse")
    ? `<div><dt>Token exchange category</dt><dd><code>${googleTokenFailure(error)}</code></dd></div>` : "";
  const diagnostics = stage ? `<dl class="connection-details">
    <div><dt>Diagnostic stage</dt><dd><code>${stage}</code></dd></div>
    ${tokenDiagnostic}
  </dl>` : "";
  return html("Sign-in unavailable", "<p>Start a new connection from your assistant. If sign-in keeps failing, contact the deployment owner.</p>" + diagnostics, undefined, 502);
});
auth.get("/authorize", async c => {
  googleClient(c.env);
  const parsed = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  if (!parsed.codeChallenge || parsed.codeChallengeMethod !== "S256") throw invalid("This client must use PKCE with S256.");
  if (parsed.scope.some(scope => !scopes.includes(scope))) {
    return Response.redirect(authorizationErrorRedirect(parsed, "invalid_scope"));
  }
  const description = await c.env.OAUTH_PROVIDER.describeConsent(parsed);
  // Browsers can apply form-action to the redirect after a form submission.
  const clientOrigin = new URL(description.redirectUri).origin;
  if (!/^https?:\/\/[a-z0-9.:[\]-]+$/i.test(clientOrigin)) throw invalid("The client callback origin is not supported.");
  const formDestinations = [new URL(google.authorization_endpoint!).origin, clientOrigin];
  const consent = await c.env.OAUTH_PROVIDER.beginConsent(parsed);
  return html(`Connect ${productName}`, `<p>Allow <strong>${safeHtml(description.clientName)}</strong> to read and manage your tasks?</p>
    <dl class="connection-details">
      <div><dt>Returns to</dt><dd>${safeHtml(description.redirectHost)}</dd></div>
      ${description.clientDomain ? `<div><dt>Client domain</dt><dd>${safeHtml(description.clientDomain)}</dd></div>` : ""}
    </dl>
    ${description.redirectIsLoopback ? '<p class="notice">Continue only if you started the local client yourself.</p>' : ""}
    <form method="post" action="/authorize" class="consent-actions">
      <input type="hidden" name="handle" value="${safeHtml(consent.handle)}">
      <button name="decision" value="allow">Sign in with Google</button>
      <button name="decision" value="deny">Deny</button>
    </form>`,
  consent.headers, 200, formDestinations);
});
auth.post("/authorize", async c => {
  const client = googleClient(c.env);
  const origin = originFor(c.req.raw, c.env);
  const requestOrigin = c.req.header("origin");
  const fetchSite = c.req.header("sec-fetch-site");
  // A no-referrer form navigation sends Origin: null. The provider binds the consent handle to the browser cookie.
  if ((requestOrigin && requestOrigin !== "null" && requestOrigin !== origin) ||
      fetchSite === "cross-site" || fetchSite === "same-site") {
    throw new Problem(403, "origin_denied", "Open the sign-in link from your assistant.");
  }
  const form = await c.req.raw.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") === "deny") {
    const denied = await c.env.OAUTH_PROVIDER.denyConsent(c.req.raw, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  if (form.get("decision") !== "allow") throw invalid("Select Sign in with Google or Deny.");
  const approved = await c.env.OAUTH_PROVIDER.approveConsent(c.req.raw, handle, { scope: scopes });
  const verifier = oauth.generateRandomCodeVerifier();
  const nonce = oauth.generateRandomNonce();
  const { state, headers } = await c.env.OAUTH_PROVIDER.beginUpstream(approved.request, { data: { verifier, nonce }, headers: approved.headers });
  const destination = new URL(google.authorization_endpoint!);
  destination.search = new URLSearchParams({
    client_id: client.client_id, redirect_uri: origin + "/auth/google/callback", response_type: "code", scope: "openid email",
    state, nonce, code_challenge: await oauth.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
  }).toString();
  headers.set("Location", destination.href);
  return new Response(null, { status: 302, headers });
});
auth.get("/auth/google/callback", async c => {
  c.set("googleCallbackStage", "callback_setup");
  const origin = originFor(c.req.raw, c.env);
  const client = googleClient(c.env);
  c.set("googleCallbackStage", "restore_oauth_transaction");
  const { request, data, headers } = await c.env.OAUTH_PROVIDER.finishUpstream<{ verifier: string; nonce: string }>(c.req.raw);
  c.set("googleCallbackStage", "validate_callback");
  const callback = new URL(c.req.url);
  if (callback.searchParams.has("error")) {
    headers.set("Location", authorizationErrorRedirect(request, "access_denied"));
    return new Response(null, { status: 302, headers });
  }
  const params = oauth.validateAuthResponse(google, client, callback, oauth.skipStateCheck);
  c.set("googleCallbackStage", "exchange_google_token");
  const response = await oauth.authorizationCodeGrantRequest(google, client, oauth.ClientSecretPost(c.env.GOOGLE_CLIENT_SECRET!),
    params, origin + "/auth/google/callback", data.verifier);
  // The library parses OAuth error responses here as part of the exchange.
  if (response.status === 200) c.set("googleCallbackStage", "validate_google_identity");
  else c.set("failedGoogleTokenResponse", true);
  const tokens = await oauth.processAuthorizationCodeResponse(google, client, response, { expectedNonce: data.nonce, requireIdToken: true });
  await oauth.validateApplicationLevelSignature(google, response);
  const claims = oauth.getValidatedIdTokenClaims(tokens);
  if (!claims || typeof claims.email !== "string" || claims.email_verified !== true) {
    throw new Problem(403, "unverified_account", "Google did not return a verified email address.");
  }
  c.set("googleCallbackStage", "save_account");
  const account = await persistGoogleAccount(c.env, claims.sub, claims.email, true);
  c.set("googleCallbackStage", "complete_mcp_authorization");
  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request, userId: account.id, scope: scopes, metadata: {}, props: { userId: account.id, epoch: account.auth_epoch },
    revokeExistingGrants: false,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
});
export function makeProvider(origin: string, handlers: Pick<OAuthProviderOptions<Env>, "apiHandler" | "defaultHandler" | "resolveExternalToken">) {
  return new OAuthProvider<Env>({
    ...handlers, apiRoute: ["/mcp", "/mcp/api/v1"], authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token", clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true, clientIdMetadataDocumentFallback: false,
    refreshTokenTTL: 30 * 86400, refreshTokenIdleTTL: 30 * 86400,
    clientRegistrationTTL: 180 * 86400, scopesSupported: scopes, requiredScopes: ["tasks:manage"],
    resourceMetadata: { resource: origin + "/mcp", authorization_servers: [origin], resource_name: productName },
    clientRegistrationCallback: ({ clientMetadata }) => {
      if (!Array.isArray(clientMetadata.redirect_uris) || clientMetadata.redirect_uris.length > 5) {
        return { code: "invalid_redirect_uri", description: "Register between one and five redirect URIs." };
      }
    },
    tokenExchangeCallback: async ({ props, env }) => {
      if (!await accountFromProps(env, props)) throw new OAuthError("invalid_grant", { description: "The account grant was revoked." });
    },
  });
}
