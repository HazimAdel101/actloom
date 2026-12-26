import { z } from "zod";
import { all, audit, conflict, first, guard, invalid, missing, paging, parseJson, preferences, stmt, uid, type Session } from "./db";
import { configureDigests } from "./notifications";
import { iso, preferencesInput, projectInput } from "./schema";

type ProjectInput = z.infer<typeof projectInput>;
interface Project {
  id: string; name: string; details: string; archived_at: number | null; deleted_at: number | null;
  created_at: number; updated_at: number;
}
function projectView(row: Project) {
  return { id: row.id, ...parseJson<Omit<ProjectInput, "name">>(row.details), name: row.name,
    archivedAt: iso(row.archived_at), deletedAt: iso(row.deleted_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
}
async function project(s: Session, id: string) {
  const row = await first<Project>(s.env, "SELECT * FROM projects WHERE user_id=? AND id=?", uid(s), id);
  if (!row) throw missing("Project");
  return row;
}
function validateProject(data: ProjectInput) {
  if (data.startDate && data.targetDate && data.startDate > data.targetDate) throw invalid("Project date range is reversed.");
  return data;
}
export async function createProject(s: Session, input: ProjectInput) {
  const { name, ...details } = validateProject(input);
  const id = crypto.randomUUID();
  await s.env.DB.batch([
    stmt(s.env, `INSERT INTO projects(id,user_id,name,details,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
    id, uid(s), name, JSON.stringify({ status: "Active", ...details }), s.now, s.now),
    audit(s, null, "project_create", { projectId: id }),
  ]);
  return projectView(await project(s, id));
}
export async function updateProject(s: Session, id: string, patch: Partial<ProjectInput>, action: "update" | "archive" | "restore" | "delete") {
  const prior = await project(s, id);
  if (prior.deleted_at !== null && action !== "restore") throw conflict("Restore this project before modifying it.");
  const { name, ...details } = validateProject({ name: prior.name, ...parseJson<Omit<ProjectInput, "name">>(prior.details), ...patch });
  if (action === "archive" || action === "delete") {
    const prefs = preferences(s.account);
    if (prefs.defaultProjectId === id) throw conflict("Change your default project before archiving or deleting it.");
  }
  await s.env.DB.batch([
    stmt(s.env, `UPDATE projects SET name=?,details=?,updated_at=?,archived_at=?,deleted_at=?
      WHERE user_id=? AND id=? AND updated_at=?`, name, JSON.stringify(details), Math.max(prior.updated_at + 1, s.now),
    action === "archive" ? s.now : action === "restore" ? null : prior.archived_at,
    action === "delete" ? s.now : action === "restore" ? null : prior.deleted_at, uid(s), id, prior.updated_at),
    guard(s.env), audit(s, null, "project_" + action, { projectId: id }),
  ]);
  return projectView(await project(s, id));
}
export async function listProjects(s: Session, options: { limit?: number; offset?: number; archived?: boolean; deleted?: boolean; name?: string }) {
  const limit = options.limit ?? 25;
  const offset = options.offset ?? 0;
  const rows = await all<Project>(s.env, `SELECT * FROM projects WHERE user_id=? AND deleted_at IS ${options.deleted ? "NOT " : ""}NULL
    ${options.deleted ? "" : "AND archived_at IS " + (options.archived ? "NOT " : "") + "NULL"}
    ${options.name ? "AND name=? COLLATE NOCASE" : ""} ORDER BY name COLLATE NOCASE,id LIMIT ? OFFSET ?`,
  uid(s), ...(options.name ? [options.name] : []), limit + 1, offset);
  return paging(rows.map(row => ({
    id: row.id, name: row.name, status: parseJson<Pick<ProjectInput, "status">>(row.details).status,
    archivedAt: iso(row.archived_at), deletedAt: iso(row.deleted_at),
  })), limit, offset);
}
export async function projectProgress(s: Session, id: string) {
  const row = await project(s, id);
  const counts = await first<{ total: number; completed: number; pending: number; cancelled: number }>(s.env, `SELECT count(*) total,
    count(completed_at) completed,count(*) FILTER(WHERE completed_at IS NULL AND status<>'Cancelled') pending,
    count(*) FILTER(WHERE status='Cancelled') cancelled
    FROM tasks WHERE user_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL`, uid(s), id);
  const denominator = (counts?.total ?? 0) - (counts?.cancelled ?? 0);
  return { project: projectView(row), ...counts, progressPercent: denominator ? Math.round(1000 * (counts?.completed ?? 0) / denominator) / 10 : null };
}
export async function updatePreferences(s: Session, patch: Partial<z.infer<typeof preferencesInput>>) {
  const p = { ...preferences(s.account), ...patch };
  if (!["Completed", "Cancelled", "To Do"].every(status => p.statuses.includes(status))) {
    throw invalid("Keep the built-in To Do, Completed, and Cancelled statuses for transitions and analytics.");
  }
  if (!p.statuses.includes(p.defaultStatus) || ["Completed", "Cancelled"].includes(p.defaultStatus) || !p.priorities.includes(p.defaultPriority)) {
    throw invalid("The default status and priority must be in your configured lists, and the status must be pending.");
  }
  if (p.workingHours.start >= p.workingHours.end) throw invalid("Working hours must start and end on the same day in chronological order.");
  if (p.defaultProjectId && !await first(s.env, `SELECT id FROM projects WHERE user_id=? AND id=?
    AND deleted_at IS NULL AND archived_at IS NULL`, uid(s), p.defaultProjectId)) throw missing("Active default project");
  if (patch.statuses || patch.priorities) {
    const active = await all<{ status: string; priority: string }>(s.env,
      "SELECT DISTINCT status,priority FROM tasks WHERE user_id=? AND deleted_at IS NULL", uid(s));
    if (active.some(row => !p.statuses.includes(row.status) || !p.priorities.includes(row.priority))) {
      throw conflict("Reassign tasks using a status or priority before removing that label.");
    }
  }
  await s.env.DB.batch([
    stmt(s.env, "UPDATE accounts SET preferences=? WHERE id=? AND preferences=?", JSON.stringify(p), uid(s), s.account.preferences),
    guard(s.env), ...(patch.notifications || patch.timezone || patch.firstWeekday ?
      configureDigests(s.env, uid(s), p, s.now, Boolean(s.account.telegram_chat)) : []),
    audit(s, null, "preferences_update"),
  ]);
  return p;
}
export async function activity(s: Session, limit: number, offset: number, taskId?: string) {
  const rows = await all<{ seq: number; task_id: string | null; action: string; at: number; undone_at: number | null }>(s.env,
    `SELECT seq,task_id,action,at,undone_at FROM activity WHERE user_id=? ${taskId ? "AND task_id=?" : ""}
    ORDER BY seq DESC LIMIT ? OFFSET ?`, uid(s), ...(taskId ? [taskId] : []), limit + 1, offset);
  return paging(rows.map(row => ({ id: row.seq, taskId: row.task_id, action: row.action, at: iso(row.at), undone: row.undone_at !== null })), limit, offset);
}
