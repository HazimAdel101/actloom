import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { all, audit, conflict, first, guard, invalid, missing, parseJson, preferences, stmt, uid, type Account, type Env, type Session } from "./db";
import { addDays, daysBetween, deadline, localDate, rule, startOfWeek, weekdayOf, zonedTime } from "./schema";
import { insertDefaultReminders, insertTask, taskValues, type Mutation, type Patch, type TaskInput } from "./tasks";

type Rule = z.infer<typeof rule>;
interface Series {
  id: string; user_id: string; template: string; rule: string; timezone: string; anchor: string;
  cursor: string; next_at: number | null; next_date: string | null; waiting_task: string | null; paused: number; revision: number;
}
const interval = (rule: Rule) => rule.interval ?? 1;
export function nextDate(anchor: string, cursor: string, rule: Rule) {
  if (rule.weekdays?.length) {
    const base = startOfWeek(anchor, 1);
    const allowed = [...new Set(rule.weekdays)].sort((a, b) => a - b);
    const current = Temporal.PlainDate.from(cursor);
    const week = Math.floor(daysBetween(base, startOfWeek(cursor, 1)) / 7);
    const weekStart = startOfWeek(cursor, 1);
    if (week % interval(rule) === 0) {
      const candidate = allowed.find(day => day > current.dayOfWeek);
      if (candidate) return addDays(weekStart, candidate - 1);
    }
    const nextWeek = week + interval(rule) - week % interval(rule);
    return addDays(base, nextWeek * 7 + allowed[0] - 1);
  }
  const after = Temporal.PlainDate.from(cursor);
  const start = Temporal.PlainDate.from(anchor);
  const count = interval(rule);
  switch (rule.frequency) {
    case "daily": return after.add({ days: count }).toString();
    case "weekly": return after.add({ weeks: count }).toString();
    case "monthly": {
      const months = (after.year - start.year) * 12 + after.month - start.month;
      return start.add({ months: months + count }).toString();
    }
    case "yearly": return start.add({ years: after.year - start.year + count }).toString();
  }
}
const midnight = (day: string, zone: string) => zonedTime(day, "00:00", zone);
function materializeAt(s: Session, template: TaskInput, day: string, zone: string) {
  const dates = occurrenceFields(template, day);
  const start = midnight(dates.startDate ?? day, zone);
  const reminders = preferences(s.account).defaultReminderMinutes;
  if (!reminders.length) return start;
  return Math.min(start, deadline(day, dates.dueTime ?? null, zone)! - Math.max(...reminders) * 60000);
}
const nextFixed = (series: Series, cursor: string, schedule = parseJson<Rule>(series.rule)) => nextDate(series.anchor, cursor, schedule);
const projectVisible = (s: Session, projectId?: string | null) => !projectId ? Promise.resolve(true) :
  first(s.env, "SELECT id FROM projects WHERE user_id=? AND id=? AND deleted_at IS NULL AND archived_at IS NULL", uid(s), projectId).then(Boolean);
const presentation = (series: Series) => ({
  id: series.id, template: parseJson<TaskInput>(series.template), rule: parseJson<Rule>(series.rule),
  timezone: series.timezone, currentOccurrence: series.cursor, nextAt: series.next_at === null ? null : new Date(series.next_at).toISOString(),
  nextOccurrence: series.next_date, waitingTaskId: series.waiting_task, paused: Boolean(series.paused), revision: series.revision,
});
async function getSeries(s: Session, id: string) {
  const row = await first<Series>(s.env, "SELECT * FROM series WHERE user_id=? AND id=?", uid(s), id);
  if (!row) throw missing("Recurring series");
  return row;
}
function occurrenceFields(template: TaskInput, date: string): TaskInput {
  const start = template.startDate && template.dueDate ?
    addDays(date, -daysBetween(template.startDate, template.dueDate)) : template.startDate;
  return { ...template, dueDate: date, startDate: start };
}
function stableTemplate(input: TaskInput, values: ReturnType<typeof taskValues>): TaskInput {
  return { ...input, priority: values.priority, status: values.status, timezone: values.timezone,
    projectId: values.project_id, parentId: values.parent_id };
}
export async function createSeries(s: Session, input: TaskInput, schedule: Rule, key?: string) {
  const fingerprint = JSON.stringify({ input, schedule });
  const previous = async () => {
    if (!key) return null;
    const row = await first<{ fingerprint: string; response: string }>(s.env,
      "SELECT fingerprint,response FROM requests WHERE user_id=? AND key=?", uid(s), "series:" + key);
    if (row && row.fingerprint !== fingerprint) throw conflict("This idempotency key belongs to different series data.");
    return row ? parseJson<{ seriesId: string; taskId: string; firstOccurrence: string }>(row.response) : null;
  };
  const prior = await previous();
  if (prior) return prior;
  if (!input.dueDate) throw invalid("Set a first due date for the recurring series.");
  const initial = taskValues(s, input);
  if (initial.status === "Completed" || initial.status === "Cancelled") throw invalid("New recurring tasks must be pending.");
  if (!await projectVisible(s, initial.project_id)) throw missing("Active project");
  if (initial.parent_id && !await first(s.env, "SELECT id FROM tasks WHERE user_id=? AND id=? AND deleted_at IS NULL", uid(s), initial.parent_id)) {
    throw missing("Parent task");
  }
  const validFirst = schedule.weekdays && !schedule.weekdays.includes(weekdayOf(input.dueDate)) ?
    nextDate(input.dueDate, input.dueDate, schedule) : input.dueDate;
  const template = stableTemplate(input, initial);
  const values = taskValues(s, occurrenceFields(template, validFirst));
  const id = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const nextDay = schedule.mode === "fixed" ? nextDate(input.dueDate, validFirst, schedule) : null;
  const next = nextDay ? materializeAt(s, template, nextDay, values.timezone) : null;
  const result = { seriesId: id, taskId, firstOccurrence: validFirst };
  const statements = [
    stmt(s.env, `INSERT INTO series(id,user_id,template,rule,timezone,anchor,cursor,next_at,next_date,waiting_task)
      VALUES(?,?,?,?,?,?,?,?,?,?)`, id, uid(s), JSON.stringify(template), JSON.stringify(schedule), values.timezone,
    input.dueDate, validFirst, next, nextDay, schedule.mode === "after_completion" ? taskId : null),
    insertTask(s, taskId, values, id, validFirst), ...insertDefaultReminders(s, taskId, values.due_at),
    audit(s, taskId, "create_recurring"),
  ];
  if (key) statements.unshift(stmt(s.env, "INSERT INTO requests VALUES(?,?,?,?,?)",
    uid(s), "series:" + key, fingerprint, JSON.stringify(result), s.now + 7 * 86400000));
  try { await s.env.DB.batch(statements); }
  catch (error) {
    const replay = await previous();
    if (replay) return replay;
    throw error;
  }
  return result;
}
export async function listSeries(s: Session, limit: number, offset: number) {
  const rows = await all<Series>(s.env, "SELECT * FROM series WHERE user_id=? ORDER BY id LIMIT ? OFFSET ?", uid(s), limit + 1, offset);
  return { items: rows.slice(0, limit).map(presentation), nextOffset: rows.length > limit ? offset + limit : null };
}
export async function updateSeries(s: Session, id: string, patch?: Patch, schedule?: Rule, paused?: boolean) {
  const row = await getSeries(s, id);
  const previous = parseJson<Rule>(row.rule);
  const selected = schedule ?? previous;
  if (selected.mode !== previous.mode) throw invalid("Create a new series to change recurrence mode.");
  const template = { ...parseJson<TaskInput>(row.template), ...patch };
  if (!template.dueDate) throw invalid("A recurring template must retain its anchor due date.");
  const values = taskValues(s, template, undefined, !patch?.status && !patch?.priority);
  if (["Completed", "Cancelled"].includes(values.status)) throw invalid("The recurring template must be pending.");
  if (!await projectVisible(s, values.project_id)) throw missing("Active project");
  if (values.parent_id && !await first(s.env, "SELECT id FROM tasks WHERE user_id=? AND id=? AND deleted_at IS NULL", uid(s), values.parent_id)) {
    throw missing("Parent task");
  }
  const anchor = patch?.dueDate ?? row.anchor;
  const baseDate = anchor > row.cursor ? anchor : row.cursor;
  let nextDay = selected.mode === "fixed" ?
    (anchor > row.cursor && (!selected.weekdays || selected.weekdays.includes(weekdayOf(anchor))) ? anchor :
      nextDate(anchor, baseDate, selected)) :
    row.next_date ?? (row.next_at === null ? null : localDate(row.next_at, row.timezone));
  if (selected.mode === "after_completion" && row.waiting_task && (schedule || patch?.timezone)) {
    const prior = await first<{ completed_at: number | null; deleted_at: number | null }>(s.env,
      "SELECT completed_at,deleted_at FROM tasks WHERE user_id=? AND id=?", uid(s), row.waiting_task);
    const completed = prior?.completed_at != null && prior.deleted_at === null ? localDate(prior.completed_at, values.timezone) : null;
    nextDay = completed ? nextDate(completed, completed, selected) : null;
  }
  const materialize = nextDay ? materializeAt(s, template, nextDay, values.timezone) : null;
  const next = materialize === null ? null : selected.mode === "after_completion" ? Math.max(s.now, materialize) : materialize;
  await s.env.DB.batch([
    stmt(s.env, `UPDATE series SET template=?,rule=?,timezone=?,anchor=?,next_at=?,next_date=?,paused=?,revision=revision+1
      WHERE user_id=? AND id=? AND revision=?`,
    JSON.stringify(stableTemplate(template, values)), JSON.stringify(selected), values.timezone, anchor, next, nextDay,
    paused === undefined ? row.paused : Number(paused), uid(s), id, row.revision),
    guard(s.env), audit(s, null, "series_update", { seriesId: id }),
  ]);
  return presentation(await getSeries(s, id));
}
export async function recurrenceMutation(s: Session, mutation: Mutation) {
  const { before, after } = mutation;
  if (!before.series_id || (before.completed_at === after.completed_at && before.deleted_at === after.deleted_at)) return [];
  const series = await getSeries(s, before.series_id);
  const schedule = parseJson<Rule>(series.rule);
  if (schedule.mode !== "after_completion") return [];
  if (series.waiting_task !== before.id) {
    if (mutation.action === "undo" && before.completed_at !== null && after.completed_at === null) {
      throw conflict("The next occurrence already exists. Reopen this occurrence explicitly to retain both records.");
    }
    return [];
  }
  const completedDay = after.completed_at === null ? null : localDate(after.completed_at, series.timezone);
  const nextDay = completedDay && after.deleted_at === null ? nextDate(completedDay, completedDay, schedule) : null;
  const nextAt = nextDay ? Math.max(s.now, materializeAt(s, parseJson<TaskInput>(series.template), nextDay, series.timezone)) : null;
  return [
    stmt(s.env, "UPDATE series SET next_at=?,next_date=?,revision=revision+1 WHERE user_id=? AND id=? AND revision=?",
      nextAt, nextDay, uid(s), series.id, series.revision), guard(s.env),
  ];
}
export async function processSeries(env: Env, now: number) {
  const due = await all<Series & { email: string; created_at: number; preferences: string; telegram_chat: string | null; auth_epoch: string }>(env,
    `SELECT s.*,a.email,a.created_at,a.preferences,a.telegram_chat,a.auth_epoch FROM series s JOIN accounts a ON a.id=s.user_id
      WHERE s.paused=0 AND s.next_at<=? ORDER BY s.next_at LIMIT 3`, now);
  for (const row of due) {
    try {
      const account: Account = { ...row, id: row.user_id };
      const s: Session = { env, account, now };
      const schedule = parseJson<Rule>(row.rule);
      const template = parseJson<TaskInput>(row.template);
      const day = row.next_date ?? localDate(row.next_at!, row.timezone);
      const taskId = crypto.randomUUID();
      const values = taskValues(s, occurrenceFields({ ...template, timezone: row.timezone }, day), undefined, true);
      if (!await projectVisible(s, values.project_id)) values.project_id = null;
      if (values.parent_id && !await first(env, "SELECT id FROM tasks WHERE user_id=? AND id=? AND deleted_at IS NULL", uid(s), values.parent_id)) {
        values.parent_id = null;
      }
      const nextDay = schedule.mode === "after_completion" ? null : nextFixed(row, day, schedule);
      const next = nextDay ? materializeAt(s, template, nextDay, row.timezone) : null;
      await env.DB.batch([
        stmt(env, "UPDATE series SET cursor=?,next_at=?,next_date=?,waiting_task=?,revision=revision+1 WHERE user_id=? AND id=? AND revision=? AND paused=0",
          day, next, nextDay, schedule.mode === "after_completion" ? taskId : null, uid(s), row.id, row.revision),
        guard(env), insertTask(s, taskId, values, row.id, schedule.mode === "after_completion" ? day + "@" + row.waiting_task : day), ...insertDefaultReminders(s, taskId, values.due_at),
        audit(s, taskId, "materialize_occurrence"),
      ]);
    } catch { console.warn("Recurring occurrence deferred"); }
  }
}
