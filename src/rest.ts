import { Hono } from "hono";
import { z } from "zod";
import { body, invalid, Problem, type Session } from "./db";
import { createToken, revokeToken } from "./data";
import { operationByName, problemBody } from "./operations";
import { id, strict } from "./schema";

type Route = { method: "get" | "post" | "patch" | "delete"; path: string; operation: string; map?: "task" | "project" | "id"; };
export const restRoutes: Route[] = [
  { method: "get", path: "/tasks", operation: "list_tasks" },
  { method: "post", path: "/tasks", operation: "create_task" },
  { method: "post", path: "/tasks/batch", operation: "create_tasks" },
  { method: "get", path: "/tasks/:id", operation: "get_task", map: "id" },
  { method: "patch", path: "/tasks/:id", operation: "update_task", map: "task" },
  { method: "post", path: "/tasks/:id/complete", operation: "complete_task", map: "task" },
  { method: "post", path: "/tasks/:id/reopen", operation: "reopen_task", map: "task" },
  { method: "delete", path: "/tasks/:id", operation: "delete_task", map: "task" },
  { method: "post", path: "/tasks/:id/restore", operation: "restore_task", map: "task" },
  { method: "get", path: "/projects", operation: "list_projects" },
  { method: "post", path: "/projects", operation: "create_project" },
  { method: "patch", path: "/projects/:id", operation: "update_project", map: "project" },
  { method: "get", path: "/projects/:id/progress", operation: "get_project_progress", map: "id" },
  { method: "get", path: "/preferences", operation: "get_user_preferences" },
  { method: "patch", path: "/preferences", operation: "update_user_preferences" },
  { method: "get", path: "/reminders", operation: "list_reminders" },
  { method: "post", path: "/reminders", operation: "create_reminder" },
  { method: "get", path: "/account", operation: "get_account_information" },
];
export const tokenInput = strict({
  label: z.string().trim().min(1).max(80),
  expiresInDays: z.int().min(1).max(90),
});
function query(request: Request) {
  const map: Record<string, unknown> = Object.create(null);
  for (const [key, value] of new URL(request.url).searchParams) {
    if (key === "tags") { map[key] = [...(map[key] as string[] ?? []), value]; continue; }
    if (Object.hasOwn(map, key)) throw invalid("Duplicate query parameter " + key + ".");
    if (["limit", "offset"].includes(key) && /^\d+$/.test(value)) map[key] = Number(value);
    else if (["pending", "archived", "deleted", "overdue", "recurring", "blocked", "includeStarting"].includes(key) && ["true", "false"].includes(value)) map[key] = value === "true";
    else if (["projectId", "parentId"].includes(key) && value === "null") map[key] = null;
    else map[key] = value;
  }
  return map;
}
const app = new Hono<{ Bindings: { session: Session } }>().basePath("/mcp/api/v1");
app.use("*", async (c, next) => { await next(); c.header("Cache-Control", "no-store"); });
app.onError((error, c) => {
  const failure = problemBody(error);
  return c.json(failure.body, failure.status as 400);
});
app.notFound(c => c.json({ ok: false, error: { code: "not_found", message: "API route not found." } }, 404));
const getInput = async (request: Request, isGet = false) => {
  if (isGet) return query(request);
  const result = await body(request);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw invalid("Send a JSON object.");
  return result as Record<string, unknown>;
};
app.post("/actions/:operation", async c => {
  const operation = operationByName.get(c.req.param("operation"));
  if (!operation) throw new Problem(404, "not_found", "Operation not found.");
  return c.json({ ok: true, data: await operation.invoke(c.env.session, await getInput(c.req.raw)) });
});
for (const route of restRoutes) {
  app.on(route.method.toUpperCase(), route.path, async c => {
    const input = await getInput(c.req.raw, route.method === "get");
    const identifier = c.req.param("id");
    if (route.map === "task") {
      if (Object.hasOwn(input, "task")) throw invalid("Use the task ID in the URL.");
      input.task = { id: identifier };
    }
    if (route.map === "id" || route.map === "project") {
      if (Object.hasOwn(input, "id")) throw invalid("Use the ID in the URL.");
      input.id = identifier;
    }
    const result = await operationByName.get(route.operation)!.invoke(c.env.session, input);
    return c.json({ ok: true, data: result }, route.method === "post" && ["create_task","create_tasks","create_project","create_reminder"].includes(route.operation) ? 201 : 200);
  });
}
app.post("/tokens", async c => {
  const input = tokenInput.safeParse(await getInput(c.req.raw));
  if (!input.success) throw invalid("Provide a label and expiresInDays between 1 and 90.");
  return c.json({ ok: true, data: await createToken(c.env.session, input.data.label, input.data.expiresInDays) }, 201);
});
app.delete("/tokens/:id", async c => {
  const tokenId = id.safeParse(c.req.param("id"));
  if (!tokenId.success) throw invalid("Token ID must be a UUID.");
  return c.json({ ok: true, data: await revokeToken(c.env.session, tokenId.data) });
});
app.get("/tokens", async c => {
  const s = c.env.session;
  const { results } = await s.env.DB.prepare(`SELECT id,label,created_at,expires_at FROM personal_tokens
    WHERE user_id=? AND expires_at>? ORDER BY created_at DESC LIMIT 10`).bind(s.account.id, s.now).all();
  return c.json({ ok: true, data: results });
});
export const rest = (request: Request, session: Session) => app.fetch(request, { session });
