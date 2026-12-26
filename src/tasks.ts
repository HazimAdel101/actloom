import { z } from "zod";
import { all, audit, conflict, first, guard, invalid, missing, paging, parseJson, preferences, stmt, uid, type Session } from "./db";
import { addDays, deadline, filters, iso, localDate, taskInput, taskPatch, taskSelector, zonedTime } from "./schema";

export type TaskInput = z.infer<typeof taskInput>;
export type Patch = z.infer<typeof taskPatch>;
export type Filter = z.infer<typeof filters>;
export interface TaskRow {
  id: string; user_id: string; title: string; description: string | null; status: string; priority: string;
  start_date: string | null; due_date: string | null; due_time: string | null; due_at: number | null;
  timezone: string; estimate_minutes: number | null; actual_minutes: number | null;
  project_id: string | null; parent_id: string | null; series_id: string | null; occurrence: string | null;
  tags: string; checklist: string; notes: string | null; completed_at: number | null;
  created_at: number; updated_at: number; archived_at: number | null; deleted_at: number | null; revision: number;
}
export const taskColumns = [
  "title","description","status","priority","start_date","due_date","due_time","due_at","timezone",
  "estimate_minutes","actual_minutes","project_id","parent_id","tags","checklist","notes","completed_at",
  "archived_at","deleted_at",
] as const;
export const blockedSql = `(t.status='Blocked' OR EXISTS (
  SELECT 1 FROM dependencies d JOIN tasks prerequisite ON prerequisite.id=d.prerequisite_id
  WHERE d.user_id=t.user_id AND d.task_id=t.id AND prerequisite.completed_at IS NULL
    AND prerequisite.status<>'Cancelled' AND prerequisite.deleted_at IS NULL
))`;
export const overdueSql = "(t.due_at<=? AND t.completed_at IS NULL AND t.status<>'Cancelled')";
export function fields(row: TaskRow): TaskInput {
  return {
    title: row.title, description: row.description, status: row.status, priority: row.priority,
    startDate: row.start_date, dueDate: row.due_date, dueTime: row.due_time, timezone: row.timezone,
    estimateMinutes: row.estimate_minutes, actualMinutes: row.actual_minutes, projectId: row.project_id,
    parentId: row.parent_id, tags: parseJson<string[]>(row.tags),
    checklist: parseJson<NonNullable<TaskInput["checklist"]>>(row.checklist), notes: row.notes,
  };
}
const overdue = (row: Pick<TaskRow, "due_at" | "completed_at" | "status">, now: number) =>
  row.due_at !== null && row.due_at <= now && row.completed_at === null && row.status !== "Cancelled";
export function detail(row: TaskRow, now: number) {
  return {
    id: row.id, ...fields(row), dueAt: iso(row.due_at), seriesId: row.series_id, occurrence: row.occurrence?.split("@")[0] ?? null,
    completedAt: iso(row.completed_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    archivedAt: iso(row.archived_at), deletedAt: iso(row.deleted_at), revision: row.revision, overdue: overdue(row, now),
  };
}
type SummaryRow = Pick<TaskRow, "id" | "title" | "status" | "priority" | "due_date" | "due_time" | "due_at" |
  "start_date" | "completed_at" | "estimate_minutes" | "project_id" | "series_id" | "revision"> & { blocked: number };
function summary(row: SummaryRow, now: number) {
  return { id: row.id, title: row.title, status: row.status, priority: row.priority,
    startDate: row.start_date, dueDate: row.due_date, dueTime: row.due_time, dueAt: iso(row.due_at),
    completedAt: iso(row.completed_at), estimateMinutes: row.estimate_minutes, projectId: row.project_id,
    seriesId: row.series_id, revision: row.revision, blocked: Boolean(row.blocked), overdue: overdue(row, now) };
}
export async function task(s: Session, id: string) {
  const row = await first<TaskRow>(s.env, "SELECT * FROM tasks WHERE user_id=? AND id=?", uid(s), id);
  if (!row) throw missing("Task");
  return row;
}
export async function selectTask(s: Session, selector: z.infer<typeof taskSelector>) {
  if (selector.id) return task(s, selector.id);
  const matches = await all<TaskRow>(s.env,
    "SELECT * FROM tasks WHERE user_id=? AND title=? COLLATE NOCASE AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 11",
    uid(s), selector.title);
  if (matches.length === 0) throw missing("Task");
  if (matches.length > 1) throw conflict("Several tasks match. Choose one by ID.", {
    candidates: matches.slice(0, 10).map(({ id, title, status, due_date, project_id }) =>
      ({ id, title, status, dueDate: due_date, projectId: project_id })), more: matches.length > 10,
  });
  return matches[0];
}
export async function taskDetail(s: Session, id: string) {
  const row = await task(s, id);
  const [dependencies, subtasks] = await Promise.all([
    all<{ id: string; title: string; status: string }>(s.env, `SELECT p.id,p.title,p.status FROM dependencies d
      JOIN tasks p ON p.id=d.prerequisite_id WHERE d.user_id=? AND d.task_id=? AND p.deleted_at IS NULL LIMIT 50`, uid(s), id),
    first<{ total: number; completed: number }>(s.env, `SELECT count(*) total,count(completed_at) completed FROM tasks
      WHERE user_id=? AND parent_id=? AND deleted_at IS NULL AND archived_at IS NULL`, uid(s), id),
  ]);
  return { ...detail(row, s.now), dependencies, subtasks,
    checklistProgress: { total: fields(row).checklist?.length ?? 0, completed: fields(row).checklist?.filter(item => item.done).length ?? 0 } };
}
export async function listTasks(s: Session, filter: Filter, unscheduled = false) {
  const args: unknown[] = [uid(s)];
  const where = ["t.user_id=?"];
  const add = (sql: string, ...values: unknown[]) => { where.push(sql); args.push(...values); };
  add(filter.deleted ? "t.deleted_at IS NOT NULL" : "t.deleted_at IS NULL");
  if (!filter.deleted) add(filter.archived ? "t.archived_at IS NOT NULL" : "t.archived_at IS NULL");
  if (filter.query) {
    const escaped = filter.query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
    add("(t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\')", "%" + escaped + "%", "%" + escaped + "%");
  }
  if (filter.projectId !== undefined) add("t.project_id IS ?", filter.projectId);
  if (filter.parentId !== undefined) add("t.parent_id IS ?", filter.parentId);
  if (filter.status) add("t.status=?", filter.status);
  if (filter.priority) add("t.priority=?", filter.priority);
  if (filter.tags?.length) {
    for (const tag of filter.tags) add("EXISTS(SELECT 1 FROM json_each(t.tags) WHERE value=?)", tag);
  }
  if (filter.from && filter.to && filter.from > filter.to) throw invalid("Date range is reversed.");
  if (filter.includeStarting && filter.from && filter.to) {
    add("(t.due_date BETWEEN ? AND ? OR t.start_date BETWEEN ? AND ?)", filter.from, filter.to, filter.from, filter.to);
  } else {
    if (filter.from) add("t.due_date>=?", filter.from);
    if (filter.to) add("t.due_date<=?", filter.to);
  }
  if (filter.startFrom && filter.startTo && filter.startFrom > filter.startTo) throw invalid("Start date range is reversed.");
  if (filter.startFrom) add("t.start_date>=?", filter.startFrom);
  if (filter.startTo) add("t.start_date<=?", filter.startTo);
  if (filter.completedFrom && filter.completedTo && filter.completedFrom > filter.completedTo) throw invalid("Completion range is reversed.");
  const { timezone } = preferences(s.account);
  if (filter.completedFrom) add("t.completed_at>=?", zonedTime(filter.completedFrom, "00:00", timezone));
  if (filter.completedTo) add("t.completed_at<?", zonedTime(addDays(filter.completedTo, 1), "00:00", timezone));
  if (filter.pending) add("t.completed_at IS NULL AND t.status<>'Cancelled'");
  if (filter.overdue === true) add(overdueSql, s.now);
  if (filter.overdue === false) add("(t.due_at IS NULL OR NOT " + overdueSql + ")", s.now);
  if (filter.blocked !== undefined) add((filter.blocked ? "" : "NOT ") + blockedSql);
  if (filter.recurring !== undefined) add(filter.recurring ? "t.series_id IS NOT NULL" : "t.series_id IS NULL");
  if (filter.dependencyId) add("EXISTS(SELECT 1 FROM dependencies d WHERE d.user_id=t.user_id AND d.task_id=t.id AND d.prerequisite_id=?)", filter.dependencyId);
  if (unscheduled) add("t.due_date IS NULL AND t.start_date IS NULL");
  const limit = filter.limit ?? 25;
  const offset = filter.offset ?? 0;
  const sort = { due: "t.due_date NULLS LAST,t.due_time NULLS LAST", recent: "t.updated_at DESC",
    title: "t.title COLLATE NOCASE", completed: "t.completed_at DESC" }[filter.sort ?? "due"];
  const rows = await all<SummaryRow>(s.env, `SELECT t.id,t.title,t.status,t.priority,t.start_date,t.due_date,
    t.due_time,t.due_at,t.completed_at,t.estimate_minutes,t.project_id,t.series_id,t.revision,${blockedSql} blocked
    FROM tasks t WHERE ${where.join(" AND ")} ORDER BY ${sort},t.id LIMIT ? OFFSET ?`, ...args, limit + 1, offset);
  return paging(rows.map(row => summary(row, s.now)), limit, offset);
}
async function checkReferences(s: Session, data: Patch, prior?: TaskRow) {
  const lookups: Promise<unknown>[] = [];
  if (data.projectId && data.projectId !== prior?.project_id) {
    lookups.push(first(s.env, "SELECT id FROM projects WHERE user_id=? AND id=? AND deleted_at IS NULL AND archived_at IS NULL",
      uid(s), data.projectId).then(row => { if (!row) throw missing("Active project"); }));
  }
  if (data.parentId && data.parentId !== prior?.parent_id) {
    lookups.push(first(s.env, "SELECT id FROM tasks WHERE user_id=? AND id=? AND deleted_at IS NULL",
      uid(s), data.parentId).then(row => { if (!row) throw missing("Parent task"); }));
  }
  await Promise.all(lookups);
}
const validLabel = (labels: string[], label: string, kind: string) => {
  const exact = labels.find(value => value.toLowerCase() === label.toLowerCase());
  if (!exact) throw invalid("Unknown " + kind + ": " + label);
  return exact;
};
export function taskValues(s: Session, data: TaskInput, before?: TaskRow, internal = false) {
  const p = preferences(s.account);
  const status = internal ? data.status ?? p.defaultStatus :
    data.status === before?.status && data.status ? data.status : validLabel(p.statuses, data.status ?? p.defaultStatus, "status");
  const priority = internal ? data.priority ?? p.defaultPriority :
    data.priority === before?.priority && data.priority ? data.priority : validLabel(p.priorities, data.priority ?? p.defaultPriority, "priority");
  const timezone = data.timezone ?? p.timezone;
  const dueDate = data.dueDate ?? null;
  const dueTime = data.dueTime ?? null;
  if (dueTime && !dueDate) throw invalid("A due time requires a due date.");
  if (data.startDate && dueDate && data.startDate > dueDate) throw invalid("Start date must be on or before due date.");
  return {
    title: data.title, description: data.description ?? null, status, priority,
    start_date: data.startDate ?? null, due_date: dueDate, due_time: dueTime,
    due_at: deadline(dueDate, dueTime, timezone), timezone,
    estimate_minutes: data.estimateMinutes ?? null, actual_minutes: data.actualMinutes ?? null,
    project_id: data.projectId === undefined ? p.defaultProjectId : data.projectId,
    parent_id: data.parentId ?? null, tags: JSON.stringify([...new Set(data.tags ?? [])]),
    checklist: JSON.stringify(data.checklist ?? []), notes: data.notes ?? null,
    completed_at: status === "Completed" ? before?.completed_at ?? s.now : null,
    archived_at: before?.archived_at ?? null, deleted_at: before?.deleted_at ?? null,
  };
}
export function insertTask(s: Session, id: string, data: ReturnType<typeof taskValues>, seriesId: string | null = null, occurrence: string | null = null) {
  return stmt(s.env, `INSERT INTO tasks(id,user_id,series_id,occurrence,created_at,updated_at,${taskColumns.join(",")})
    VALUES(?,?,?,?,?,?,${taskColumns.map(() => "?").join(",")})`, id, uid(s), seriesId, occurrence, s.now, s.now,
    ...taskColumns.map(column => data[column]));
}
export function insertDefaultReminders(s: Session, taskId: string, dueAt: number | null) {
  if (dueAt === null) return [];
  return [...new Set(preferences(s.account).defaultReminderMinutes)].map(offset => stmt(s.env,
    "INSERT INTO reminders(id,user_id,task_id,next_at,offset_minutes) VALUES(?,?,?,?,?)",
    crypto.randomUUID(), uid(s), taskId, dueAt - offset * 60000, offset));
}
export async function createTasks(s: Session, input: TaskInput[], key?: string) {
  const fingerprint = JSON.stringify(input);
  const previous = async () => {
    if (!key) return null;
    const entry = await first<{ fingerprint: string; response: string }>(s.env,
      "SELECT fingerprint,response FROM requests WHERE user_id=? AND key=?", uid(s), key);
    if (entry && entry.fingerprint !== fingerprint) throw conflict("This idempotency key belongs to different task data.");
    return entry && parseJson<{ id: string; title: string; revision: number }[]>(entry.response);
  };
  const existing = await previous();
  if (existing) return existing;
  const records = await Promise.all(input.map(async data => {
    const values = taskValues(s, data);
    await checkReferences(s, { ...data, projectId: values.project_id });
    return { id: crypto.randomUUID(), values };
  }));
  const result = records.map(({ id, values }) => ({ id, title: values.title, revision: 1 }));
  const group = records.length > 1 ? crypto.randomUUID() : null;
  const statements = records.flatMap(({ id, values }) => [
    insertTask(s, id, values), audit(s, id, "create", null, 1, group), ...insertDefaultReminders(s, id, values.due_at),
  ]);
  if (key) statements.unshift(stmt(s.env, "INSERT INTO requests VALUES(?,?,?,?,?)",
    uid(s), key, fingerprint, JSON.stringify(result), s.now + 7 * 86400000));
  try { await s.env.DB.batch(statements); }
  catch (error) {
    const replay = await previous();
    if (replay) return replay;
    throw error;
  }
  return result;
}
export type TaskAction = "update" | "complete" | "reopen" | "reschedule" | "archive" | "delete" | "restore" | "undo";
export interface Mutation { before: TaskRow; after: TaskRow; action: TaskAction; statements: D1PreparedStatement[]; }
export async function prepareMutation(s: Session, before: TaskRow, patch: Patch, action: TaskAction, expected?: number, restore?: TaskRow | null, group: string | null = null): Promise<Mutation> {
  if (expected !== undefined && before.revision !== expected) throw conflict("Task revision is stale. Reload it before retrying.");
  if (before.deleted_at !== null && action !== "restore" && action !== "undo") throw conflict("Restore this deleted task before editing it.");
  await checkReferences(s, patch, before);
  const merged = { ...fields(before), ...patch };
  if (patch.dueDate === null && patch.dueTime === undefined) merged.dueTime = null;
  if (action === "reopen") merged.status = "To Do";
  if (action === "complete") merged.status = "Completed";
  const values = action === "undo" ? restore ?? { ...before, deleted_at: s.now } : taskValues(s, merged, before);
  if (action === "archive") values.archived_at = s.now;
  if (action === "delete") values.deleted_at = s.now;
  if (action === "restore") { values.deleted_at = null; values.archived_at = null; }
  const revision = before.revision + 1;
  const after = { ...before, ...values, revision, updated_at: s.now };
  const statements = [
    stmt(s.env, `UPDATE tasks SET ${taskColumns.map(column => column + "=?").join(",")}, updated_at=?,revision=?
      WHERE user_id=? AND id=? AND revision=?`,
    ...taskColumns.map(column => after[column]), s.now, revision, uid(s), before.id, before.revision),
    guard(s.env), audit(s, before.id, action, before, action === "undo" ? null : revision, group),
  ];
  if (before.due_at !== after.due_at) statements.push(stmt(s.env, `UPDATE reminders SET next_at=CASE WHEN ? IS NULL THEN NULL
    ELSE ?-offset_minutes*60000 END,revision=revision+1 WHERE user_id=? AND task_id=? AND cancelled=0 AND offset_minutes IS NOT NULL`,
  after.due_at, after.due_at, uid(s), before.id));
  return { before, after, action, statements };
}
export async function dependencies(s: Session, id: string, prerequisite: string, action: "add" | "remove") {
  const [target, source] = await Promise.all([task(s, id), task(s, prerequisite)]);
  if (target.deleted_at !== null || source.deleted_at !== null) throw missing("Active task");
  const change = action === "add" ? "INSERT OR IGNORE INTO dependencies VALUES(?,?,?)" :
    "DELETE FROM dependencies WHERE user_id=? AND task_id=? AND prerequisite_id=?";
  await s.env.DB.batch([stmt(s.env, change, uid(s), id, prerequisite),
    audit(s, id, "dependency_" + action, { prerequisiteId: prerequisite })]);
  return taskDetail(s, id);
}
export function shiftedDates(row: TaskRow, days: number, now: number): Patch {
  return {
    startDate: row.start_date ? addDays(row.start_date, days) : null,
    dueDate: addDays(row.due_date ?? localDate(now, row.timezone), days),
  };
}
