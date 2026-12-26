import { defaultPreferences, type Preferences } from "./schema";

interface RateLimiter { limit(input: { key: string }): Promise<{ success: boolean }>; }
export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  PUBLIC_RATE: RateLimiter;
  USER_RATE: RateLimiter;
  PUBLIC_ORIGIN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  OWNER_EMAIL?: string;
  ALLOW_SIGNUPS?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
}
export interface Account {
  id: string;
  email: string;
  created_at: number;
  preferences: string;
  telegram_chat: string | null;
  auth_epoch: string;
}
export interface Session { env: Env; account: Account; now: number; token?: string; }
export class Problem extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
export const invalid = (message: string) => new Problem(400, "invalid_input", message);
export const missing = (entity: string) => new Problem(404, "not_found", entity + " was not found.");
export const conflict = (message: string, details?: unknown) => new Problem(409, "conflict", message, details);
export const parseJson = <T>(value: string): T => JSON.parse(value) as T;
export const preferences = (account: Account): Preferences =>
  ({ ...defaultPreferences, ...parseJson<Partial<Preferences>>(account.preferences) });
export const stmt = (env: Env, sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values);
export const all = async <T>(env: Env, sql: string, ...values: unknown[]) =>
  (await stmt(env, sql, ...values).all<T>()).results;
export const first = <T>(env: Env, sql: string, ...values: unknown[]) =>
  stmt(env, sql, ...values).first<T>();
export const run = (env: Env, sql: string, ...values: unknown[]) => stmt(env, sql, ...values).run();
export const guard = (env: Env) => stmt(env, "INSERT INTO mutation_guard SELECT 0 WHERE changes()<>1");
export const uid = (session: Session) => session.account.id;
export const audit = (s: Session, taskId: string | null, action: string, before: unknown = null, revision: number | null = null, group: string | null = null) =>
  stmt(s.env, "INSERT INTO activity(user_id,task_id,action,before_state,after_revision,at,undoable,group_id) VALUES(?,?,?,?,?,?,?,?)",
    uid(s), taskId, action, before === null ? null : JSON.stringify(before), revision, s.now, Number(revision !== null), group);
export function report(error: unknown) {
  if (error instanceof Problem) return error;
  const message = error instanceof Error ? error.message : "";
  if (/too many|overloaded|quota|exceeded|rate.?limit|resource limit/i.test(message)) {
    return new Problem(503, "capacity_limited", "Service capacity is temporarily limited. Try again later.");
  }
  if (/Dependency cycle|Parent cycle/i.test(message)) return conflict("That change would create a cycle.");
  if (/mutation_guard|CHECK constraint failed: ok|UNIQUE constraint/i.test(message)) {
    return conflict("The data changed while you were editing. Reload it before retrying.");
  }
  if (/FOREIGN KEY/i.test(message)) return conflict("A referenced record no longer exists.");
  console.error("Request failed", { category: error instanceof Error ? error.name : "unknown" });
  return new Problem(500, "internal_error", "The operation could not be completed.");
}
export function paging<T>(rows: T[], limit: number, offset: number) {
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}
export async function body(request: Request, max = 262144): Promise<unknown> {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new Problem(415, "unsupported_media_type", "Send an application/json body.");
  }
  if (Number(request.headers.get("content-length")) > max) throw new Problem(413, "body_too_large", "Request exceeds the size limit.");
  const reader = request.body?.getReader();
  if (!reader) throw invalid("A JSON body is required.");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  let result = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new Problem(413, "body_too_large", "Request exceeds the size limit.");
      }
      result += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(result + decoder.decode());
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw invalid("The request contains invalid UTF-8 JSON.");
  }
}
