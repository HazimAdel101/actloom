import { z } from "zod";
import { all, conflict, first, guard, invalid, preferences, report, stmt, uid, type Session } from "./db";
import { addDays, date, filters, id, instant, iso, key, localDate, onlyId, page, preferencesInput, projectInput, range, reminderInput, rule, startOfWeek, strict, taskInput, taskPatch, taskSelector, time } from "./schema";
import { createTasks, dependencies, detail, fields, listTasks, prepareMutation, selectTask, shiftedDates, task, taskDetail, type Mutation, type TaskRow } from "./tasks";
import { activity, createProject, listProjects, projectProgress, updatePreferences, updateProject } from "./organization";
import { createSeries, listSeries, recurrenceMutation, updateSeries } from "./recurring";
import { beginTelegram, changeReminder, deliveries, listReminders, saveReminder, telegramEnabled, unlinkTelegram } from "./notifications";
import { comparePeriods, completionBuckets, planningContext, productivity, workload } from "./planning";
import { clearSessions, deleteAccount, exportAccount, exportTasks, importTasks } from "./data";

type Flags = { read?: boolean; destructive?: boolean; idempotent?: boolean };
const read = { read: true };
const destructive = { destructive: true };
const empty = strict({});
const pages = strict(page);
const exportPage = { limit: z.int().min(1).max(20).optional(), offset: z.int().min(0).max(10000000).optional() };
const confirmation = z.literal(true).describe("Set only after the user explicitly confirms the destructive action.");
const selector = strict({ task: taskSelector });
const actionOptions = { task: taskSelector, revision: z.int().positive().optional() };
const limits = (input: { limit?: number; offset?: number }, defaultLimit = 25) => [input.limit ?? defaultLimit, input.offset ?? 0] as const;
export interface Operation {
  name: string; description: string; schema: z.ZodType; flags: Flags;
  invoke(s: Session, input: unknown): Promise<unknown>;
}
function op<T extends z.ZodType>(name: string, description: string, schema: T, flags: Flags,
  run: (s: Session, input: z.output<T>) => unknown | Promise<unknown>): Operation {
  return { name, description, schema, flags, async invoke(s, input) {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw invalid(parsed.error.issues.slice(0, 5).map(issue =>
      (issue.path.length ? issue.path.join(".") + ": " : "") + issue.message).join("; "));
    return run(s, parsed.data);
  } };
}
async function commit(s: Session, mutations: Mutation[], additional: D1PreparedStatement[] = []) {
  const statements = await Promise.all(mutations.map(async item => [...item.statements, ...await recurrenceMutation(s, item)]));
  await s.env.DB.batch([...statements.flat(), ...additional]);
  return mutations.map(item => detail(item.after, s.now));
}
const today = (s: Session) => localDate(s.now, preferences(s.account).timezone);
const taskBatch = z.array(taskInput).min(1).max(8);
const exportedTask = taskInput.extend({
  id, dueAt: instant.nullable(), seriesId: id.nullable(), occurrence: date.nullable(),
  completedAt: instant.nullable(), createdAt: instant, updatedAt: instant, archivedAt: instant.nullable(),
  deletedAt: instant.nullable(), revision: z.int().positive(), overdue: z.boolean(),
});
const taskTarget = strict(actionOptions);
const dates = strict({ dueDate: date, dueTime: time.nullable().optional(), startDate: date.nullable().optional() });
export const operations: Operation[] = [
  op("create_task", "Create one task. Only title is required. Use a stable idempotency key for retries.", strict({ task: taskInput, idempotencyKey: key.optional() }), {},
    async (s, input) => (await createTasks(s, [input.task], input.idempotencyKey ? "create:" + input.idempotencyKey : undefined))[0]),
  op("create_tasks", "Create up to 8 tasks atomically. Resolve the project ID first. Reuse the key only for an exact retry.", strict({ tasks: taskBatch, idempotencyKey: key }), {},
    async (s, input) => ({ items: await createTasks(s, input.tasks, "batch:" + input.idempotencyKey) })),
  op("get_task", "Retrieve full task fields, prerequisites and subtask counts by ID.", onlyId, read, (s, input) => taskDetail(s, input.id)),
  op("list_tasks", "List or search task titles and descriptions. Dates are inclusive. Returns compact summaries with pagination.", filters, read, listTasks),
  op("update_task", "Update selected task fields. Exact title matches return candidates if ambiguous. Supply revision to guard against stale edits.",
    strict({ ...actionOptions, patch: taskPatch }), {},
    async (s, input) => (await commit(s, [await prepareMutation(s, await selectTask(s, input.task), input.patch, "update", input.revision)]))[0]),
  op("complete_task", "Complete a task and preserve its completion timestamp. Accepts an ID or exact title.", taskTarget, {},
    async (s, input) => {
      const row = await selectTask(s, input.task);
      return row.completed_at !== null && row.deleted_at === null && (input.revision === undefined || input.revision === row.revision) ?
        detail(row, s.now) : (await commit(s, [await prepareMutation(s, row, {}, "complete", input.revision)]))[0];
    }),
  op("reopen_task", "Move a task back to To Do and clear its completion timestamp.", taskTarget, {},
    async (s, input) => (await commit(s, [await prepareMutation(s, await selectTask(s, input.task), {}, "reopen", input.revision)]))[0]),
  op("reschedule_task", "Set a new due date and optionally change due time and start date.",
    strict({ ...actionOptions, schedule: dates }), {},
    async (s, input) => (await commit(s, [await prepareMutation(s, await selectTask(s, input.task), input.schedule, "reschedule", input.revision)]))[0]),
  op("postpone_task", "Shift the task dates by a given number of calendar days.",
    strict({ ...actionOptions, days: z.int().min(1).max(365) }), {},
    async (s, input) => {
      const row = await selectTask(s, input.task);
      return (await commit(s, [await prepareMutation(s, row, shiftedDates(row, input.days, s.now), "reschedule", input.revision)]))[0];
    }),
  op("duplicate_task", "Copy task fields and reset completion, time spent and checklist progress.",
    strict({ ...selector.shape, idempotencyKey: key }), {},
    async (s, input) => {
      const row = await selectTask(s, input.task);
      if (row.deleted_at !== null) throw conflict("Restore this task before copying it.");
      const copy = fields(row);
      const p = preferences(s.account);
      return (await createTasks(s, [{ ...copy, status: p.defaultStatus, actualMinutes: null,
        checklist: copy.checklist?.map(item => ({ ...item, done: false })) }], "copy:" + input.idempotencyKey))[0];
    }),
  op("archive_task", "Archive a task so it drops out of active planning.", taskTarget, {},
    async (s, input) => (await commit(s, [await prepareMutation(s, await selectTask(s, input.task), {}, "archive", input.revision)]))[0]),
  op("delete_task", "Soft-delete a task after the user confirms. It can be restored.", strict({ ...actionOptions, confirm: confirmation }), destructive,
    async (s, input) => (await commit(s, [await prepareMutation(s, await selectTask(s, input.task), {}, "delete", input.revision)]))[0]),
  op("restore_task", "Restore a deleted or archived task.", taskTarget, {},
    async (s, input) => (await commit(s, [await prepareMutation(s, await selectTask(s, input.task), {}, "restore", input.revision)]))[0]),
  op("bulk_update_tasks", "Atomically update, reschedule, archive, or delete 1–8 exact task IDs. Confirm before bulk deletion.",
    strict({ changes: z.array(strict({ id, revision: z.int().positive().optional(), patch: taskPatch })).min(1).max(8),
      action: z.enum(["update", "archive", "delete"]).optional(), confirm: confirmation.optional() }), destructive,
    async (s, input) => {
      if (new Set(input.changes.map(change => change.id)).size !== input.changes.length) throw invalid("Task IDs must be unique in a bulk update.");
      if (input.action === "delete" && !input.confirm) throw invalid("Confirm bulk deletion first.");
      const group = crypto.randomUUID();
      const mutations = await Promise.all(input.changes.map(async change =>
        prepareMutation(s, await task(s, change.id), change.patch, input.action ?? "update", change.revision, undefined, group)));
      return { items: await commit(s, mutations) };
    }),
  op("undo_last_change", "Undo the latest undoable task change. Refuses if the task changed since the logged revision.", empty, destructive,
    async s => {
      type Change = { seq: number; task_id: string; before_state: string | null; after_revision: number; group_id: string | null };
      const latest = await first<Change>(s.env, `SELECT seq,task_id,before_state,after_revision,group_id FROM activity
        WHERE user_id=? AND undoable=1 AND undone_at IS NULL ORDER BY seq DESC LIMIT 1`, uid(s));
      if (!latest) throw conflict("There is no recent task change to undo.");
      const changes = latest.group_id ? await all<Change>(s.env, `SELECT seq,task_id,before_state,after_revision,group_id FROM activity
        WHERE user_id=? AND group_id=? AND undoable=1 AND undone_at IS NULL ORDER BY seq DESC LIMIT 8`,
      uid(s), latest.group_id) : [latest];
      const mutations = await Promise.all(changes.map(async change => {
        const row = await task(s, change.task_id);
        const snapshot = change.before_state ? JSON.parse(change.before_state) as TaskRow : null;
        const mutation = await prepareMutation(s, row, {}, "undo", change.after_revision, snapshot);
        return { mutation, change, snapshot };
      }));
      const items = await commit(s, mutations.map(item => item.mutation), mutations.flatMap(({ mutation, change, snapshot }) => [
        stmt(s.env, "UPDATE activity SET undone_at=? WHERE user_id=? AND seq=? AND undone_at IS NULL", s.now, uid(s), change.seq), guard(s.env),
        ...(snapshot ? [stmt(s.env, `UPDATE activity SET after_revision=? WHERE user_id=? AND task_id=?
          AND after_revision=? AND undoable=1 AND undone_at IS NULL`, mutation.after.revision, uid(s), mutation.before.id, snapshot.revision)] : []),
      ]));
      return { items };
    }),
  op("create_project", "Create a project or area of responsibility. Only the name is required.", projectInput, {}, createProject),
  op("list_projects", "List projects, optionally finding an exact name.", strict({ ...page, name: projectInput.shape.name.optional(), archived: z.boolean().optional(), deleted: z.boolean().optional() }), read, listProjects),
  op("update_project", "Edit, archive, restore or soft-delete a project. Obtain confirmation before deletion.",
    strict({ id, patch: projectInput.partial().optional(), action: z.enum(["update", "archive", "restore", "delete"]).optional(), confirm: confirmation.optional() }),
    destructive, (s, input) => {
      if (input.action === "delete" && !input.confirm) throw invalid("Confirm project deletion first.");
      return updateProject(s, input.id, input.patch ?? {}, input.action ?? "update");
    }),
  op("get_project_progress", "Get project completion counts and progress excluding cancelled tasks.", onlyId, read, (s, input) => projectProgress(s, input.id)),
  op("create_subtask", "Create a nested subtask. Save generated subtasks only when the user authorizes it.",
    strict({ parentId: id, task: taskInput.omit({ parentId: true }), idempotencyKey: key }), {},
    async (s, input) => (await createTasks(s, [{ ...input.task, parentId: input.parentId }], "subtask:" + input.idempotencyKey))[0]),
  op("manage_task_dependencies", "Add or remove a prerequisite. Circular dependencies are rejected.",
    strict({ id, prerequisiteId: id, action: z.enum(["add", "remove"]) }), {},
    (s, input) => dependencies(s, input.id, input.prerequisiteId, input.action)),
  op("get_today_tasks", "List tasks starting or due today in the user's timezone.", strict({ ...page, pending: z.boolean().optional() }), read,
    (s, input) => listTasks(s, { ...input, from: today(s), to: today(s), includeStarting: true })),
  op("get_upcoming_tasks", "List upcoming pending tasks, including tomorrow or a date range. Start defaults to today.",
    strict({ ...page, from: date.optional(), days: z.int().min(1).max(365).optional(), projectId: id.optional() }), read,
    (s, input) => { const from = input.from ?? today(s); return listTasks(s, { ...input, from, to: addDays(from, (input.days ?? 7) - 1), pending: true }); }),
  op("get_overdue_tasks", "List open tasks past their deadlines, optionally by project.", strict({ ...page, projectId: id.optional() }), read,
    (s, input) => listTasks(s, { ...input, overdue: true })),
  op("get_unscheduled_tasks", "List pending tasks without start or due dates.", pages, read,
    (s, input) => listTasks(s, { ...input, pending: true }, true)),
  op("get_blocked_tasks", "List open tasks marked Blocked or waiting for an unfinished dependency.", strict({ ...page, projectId: id.optional() }), read,
    (s, input) => listTasks(s, { ...input, pending: true, blocked: true })),
  op("get_daily_workload", "Compare estimated work and working hours for one local date.", strict({ date: date.optional(), projectId: id.optional() }), read,
    (s, input) => workload(s, input.date ?? today(s), input.date ?? today(s), input.projectId)),
  op("get_weekly_workload", "Compare daily estimates and working hours across the configured week.", strict({ date: date.optional(), projectId: id.optional() }), read,
    (s, input) => { const start = startOfWeek(input.date ?? today(s), preferences(s.account).firstWeekday); return workload(s, start, addDays(start, 6), input.projectId); }),
  op("get_planning_context", "Get timezone, working hours, planning preferences, and candidate tasks for an advisory daily or weekly plan.",
    strict({ date: date.optional(), days: z.int().min(1).max(14).optional() }), read, (s, input) => planningContext(s, input.date, input.days)),
  op("create_recurring_task", "Create a recurring series with a first due date and a rule. Future occurrences keep separate completion records.",
    strict({ task: taskInput, rule, idempotencyKey: key }), {}, (s, input) => createSeries(s, input.task, input.rule, input.idempotencyKey)),
  op("list_recurring_tasks", "List recurring series and their next scheduled occurrences.", pages, read, (s, input) => listSeries(s, ...limits(input))),
  op("update_recurring_task", "Change the template or cadence of future occurrences, or pause or resume the series. Edit existing occurrences as tasks.",
    strict({ id, template: taskPatch.optional(), rule: rule.optional(), paused: z.boolean().optional() }), {},
    (s, input) => updateSeries(s, input.id, input.template, input.rule, input.paused)),
  op("create_reminder", "Schedule a reminder at an absolute time or before a task deadline. Delivery requires a linked Telegram account.",
    reminderInput, {}, saveReminder),
  op("update_reminder", "Replace a reminder's schedule or message.", strict({ id, reminder: reminderInput }), {},
    (s, input) => saveReminder(s, input.reminder, input.id)),
  op("snooze_reminder", "Move a reminder to a future instant with an explicit offset.", strict({ id, until: instant }), {},
    (s, input) => changeReminder(s, input.id, input.until)),
  op("cancel_reminder", "Cancel a reminder and its pending deliveries.", onlyId, {},
    (s, input) => changeReminder(s, input.id)),
  op("list_reminders", "List reminder schedules or delivery outcomes. A scheduled reminder is not proof of delivery.",
    strict({ ...page, taskId: id.optional(), view: z.enum(["schedule", "deliveries"]).optional() }), read,
    (s, input) => input.view === "deliveries" ? deliveries(s, ...limits(input)) : listReminders(s, ...limits(input), input.taskId)),
  op("get_productivity_summary", "Calculate task counts, completion and on-time rates, and estimated versus actual time for an inclusive date range.", range, read, productivity),
  op("get_completion_statistics", "Return daily, weekly or monthly completion counts in the user's timezone.",
    strict({ range, group: z.enum(["day", "week", "month"]), ...page }), read,
    (s, input) => completionBuckets(s, input.range, input.group, ...limits(input, 31))),
  op("compare_periods", "Compare two inclusive productivity ranges, optionally by project.", strict({ current: range, previous: range }), read,
    (s, input) => comparePeriods(s, input.current, input.previous)),
  op("get_activity_history", "List recent task and account changes, optionally for one task.", strict({ ...page, taskId: id.optional() }), read,
    (s, input) => activity(s, ...limits(input), input.taskId)),
  op("get_user_preferences", "Get timezone, date format, status and priority choices, work hours and notification settings.", empty, read,
    s => preferences(s.account)),
  op("update_user_preferences", "Change provided preference fields. Keep built-in To Do, Completed and Cancelled statuses.",
    preferencesInput.partial(), {}, updatePreferences),
  op("export_tasks", "Export task records as JSON or CSV. Request all pages until nextOffset is null.",
    strict({ format: z.enum(["json", "csv"]), ...exportPage }), read, (s, input) => exportTasks(s, input.format, ...limits(input, 10))),
  op("import_tasks", "Import 1–8 tasks from a JSON array or CSV string. Use a stable idempotency key.",
    strict({ format: z.enum(["json", "csv"]),
      data: z.union([z.string().max(200000), z.array(z.union([taskInput, exportedTask])).min(1).max(8)]), idempotencyKey: key }),
    {}, importTasks),
  op("export_account_data", "Export account records one paginated section at a time. Includes private history.",
    strict({ section: z.enum(["account","tasks","projects","dependencies","series","reminders","deliveries","activity","schedule","requests","credentials"]), ...exportPage }),
    read, (s, input) => exportAccount(s, input.section, ...limits(input, 10))),
  op("get_account_information", "Get the connected Google account, current local date, and Telegram connection status.", empty, read,
    s => ({ email: s.account.email, createdAt: iso(s.account.created_at), timezone: preferences(s.account).timezone,
      localDate: today(s), telegramConfigured: telegramEnabled(s.env), telegramConnected: Boolean(s.account.telegram_chat) })),
  op("manage_telegram", "Create a private Telegram linking URL, or disconnect Telegram.",
    strict({ action: z.enum(["link", "unlink"]), confirm: confirmation.optional() }), destructive,
    (s, input) => {
      if (input.action === "link") return beginTelegram(s);
      if (!input.confirm) throw invalid("Confirm disconnecting Telegram first.");
      return unlinkTelegram(s);
    }),
  op("revoke_account_sessions", "Invalidate all OAuth sessions and personal access tokens. Sign in again to reconnect.",
    strict({ confirm: confirmation }), destructive, clearSessions),
  op("delete_account", "Permanently delete the account's live data and credentials after explicit confirmation.",
    strict({ confirm: confirmation, email: z.email() }), destructive, (s, input) => {
      if (input.email.toLowerCase() !== s.account.email) throw invalid("Enter the signed-in account email to confirm deletion.");
      return deleteAccount(s);
    }),
  op("get_system_status", "Check database connectivity, the last scheduler invocation, and Telegram configuration.", empty, read, async s => {
    const latest = await first<{ last_run_at: number; had_error: number }>(s.env, "SELECT last_run_at,had_error FROM scheduler_health WHERE id=1");
    return { database: "ok", lastCronRunAt: iso(latest?.last_run_at ?? null), lastCronHadError: latest ? Boolean(latest.had_error) : null,
      telegramConfigured: telegramEnabled(s.env) };
  }),
];
export const operationByName = new Map(operations.map(operation => [operation.name, operation]));
export function problemBody(error: unknown) {
  const problem = report(error);
  return { status: problem.status, body: { ok: false, error: { code: problem.code, message: problem.message, details: problem.details } } };
}
