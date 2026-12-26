import { Temporal } from "@js-temporal/polyfill";
import { all, first, invalid, preferences, uid, type Session } from "./db";
import { addDays, daysBetween, localDate, startOfWeek, weekdayOf, zonedTime } from "./schema";
import { listTasks } from "./tasks";

interface Range { from: string; to: string; projectId?: string; }
interface WorkloadRow { day: string; tasks: number; estimated: number; unestimated: number; }
export async function workload(s: Session, from: string, to: string, projectId?: string) {
  const span = daysBetween(from, to);
  if (span < 0 || span > 30) throw invalid("Workload covers between 1 and 31 days.");
  const p = preferences(s.account);
  const rows = await all<WorkloadRow>(s.env, `SELECT coalesce(start_date,due_date) day,count(*) tasks,
    coalesce(sum(estimate_minutes),0) estimated,count(*)-count(estimate_minutes) unestimated
    FROM tasks WHERE user_id=? AND deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL AND status<>'Cancelled'
    AND ((start_date BETWEEN ? AND ?) OR (start_date IS NULL AND due_date BETWEEN ? AND ?))
    ${projectId ? "AND project_id=?" : ""} GROUP BY 1`,
  uid(s), from, to, from, to, ...(projectId ? [projectId] : []));
  const days = Array.from({ length: span + 1 }, (_, index) => {
    const date = addDays(from, index);
    const data = rows.find(row => row.day === date);
    const available = p.workingDays.includes(weekdayOf(date)) ? Math.max(0,
      (zonedTime(date, p.workingHours.end, p.timezone) - zonedTime(date, p.workingHours.start, p.timezone)) / 60000) : 0;
    const estimated = data?.estimated ?? 0;
    return { date, tasks: data?.tasks ?? 0, estimatedMinutes: estimated, unestimatedTasks: data?.unestimated ?? 0,
      availableMinutes: available, remainingMinutes: Math.max(0, available - estimated), overloaded: estimated > available };
  });
  return { timezone: p.timezone, workingHours: p.workingHours, days };
}
export async function planningContext(s: Session, date?: string, days = 1) {
  const p = preferences(s.account);
  const start = date ?? localDate(s.now, p.timezone);
  const end = addDays(start, days - 1);
  const [schedule, due, overdue, unscheduled] = await Promise.all([
    workload(s, start, end), listTasks(s, { from: start, to: end, pending: true, includeStarting: true, limit: 20 }),
    listTasks(s, { overdue: true, limit: 10 }), listTasks(s, { pending: true, limit: 10 }, true),
  ]);
  return { date: start, through: end, timezone: p.timezone, language: p.language, dateFormat: p.dateFormat,
    priorities: p.priorities, firstWeekday: p.firstWeekday, planningNotes: p.planningNotes, schedule, due, overdue, unscheduled };
}
type Totals = { total: number; completed: number; pending: number; overdue: number; dueCompleted: number; onTime: number;
  estimatedMinutes: number; actualMinutes: number; completedInPeriod: number };
async function totals(s: Session, range: Range) {
  const p = preferences(s.account);
  const after = zonedTime(range.from, "00:00", p.timezone);
  const until = zonedTime(addDays(range.to, 1), "00:00", p.timezone);
  const row = await first<Totals>(s.env, `SELECT count(*) total,count(completed_at) completed,
    count(*) FILTER(WHERE completed_at IS NULL AND status<>'Cancelled') pending,
    count(*) FILTER(WHERE due_at<=? AND completed_at IS NULL AND status<>'Cancelled') overdue,
    count(*) FILTER(WHERE completed_at IS NOT NULL AND due_at IS NOT NULL) dueCompleted,
    count(*) FILTER(WHERE completed_at<=due_at) onTime,
    coalesce(sum(estimate_minutes),0) estimatedMinutes,coalesce(sum(actual_minutes),0) actualMinutes,
    count(*) FILTER(WHERE completed_at>=? AND completed_at<?) completedInPeriod
    FROM tasks WHERE user_id=? AND deleted_at IS NULL ${range.projectId ? "AND project_id=?" : ""}
    AND ((created_at>=? AND created_at<?) OR (completed_at>=? AND completed_at<?) OR due_date BETWEEN ? AND ?)`,
  s.now, after, until, uid(s), ...(range.projectId ? [range.projectId] : []), after, until, after, until, range.from, range.to);
  const rate = (numerator: number, denominator: number) => denominator ? Math.round(numerator * 1000 / denominator) / 10 : null;
  return { range, ...row, completionRatePercent: rate(row!.completed, row!.completed + row!.pending),
    onTimeCompletionRatePercent: rate(row!.onTime, row!.dueCompleted) };
}
export async function completionBuckets(s: Session, range: Range, group: "day" | "week" | "month", limit = 100, offset = 0) {
  const p = preferences(s.account);
  const start = Temporal.PlainDate.from(range.from);
  let initial = start;
  if (group === "week") initial = Temporal.PlainDate.from(startOfWeek(range.from, p.firstWeekday));
  if (group === "month") initial = start.with({ day: 1 });
  const advance = (day: Temporal.PlainDate, amount: number) => day.add(group === "day" ? { days: amount } :
    group === "week" ? { weeks: amount } : { months: amount });
  const buckets: Array<{ period: string; start: number; end: number }> = [];
  let day = advance(initial, offset);
  const stop = addDays(range.to, 1);
  for (; day.toString() < stop && buckets.length < limit; day = advance(day, 1)) {
    const period = day.toString();
    const from = period < range.from ? range.from : period;
    const next = advance(day, 1).toString();
    buckets.push({ period, start: zonedTime(from, "00:00", p.timezone),
      end: zonedTime(next > stop ? stop : next, "00:00", p.timezone) });
  }
  const items = await all<{ period: string; completed: number }>(s.env, `SELECT json_extract(value,'$.period') period,
    (SELECT count(*) FROM tasks t WHERE t.user_id=? AND t.deleted_at IS NULL AND
    t.completed_at>=json_extract(value,'$.start') AND t.completed_at<json_extract(value,'$.end')
    ${range.projectId ? "AND t.project_id=?" : ""}) completed FROM json_each(?) ORDER BY period`,
  uid(s), ...(range.projectId ? [range.projectId] : []), JSON.stringify(buckets));
  return { timezone: p.timezone, group, items, nextOffset: day.toString() < stop ? offset + limit : null };
}
export const productivity = totals;
export async function comparePeriods(s: Session, current: Range, previous: Range) {
  const [a, b] = await Promise.all([totals(s, current), totals(s, previous)]);
  return { current: a, previous: b, delta: { completed: a.completedInPeriod! - b.completedInPeriod!,
    estimatedMinutes: a.estimatedMinutes! - b.estimatedMinutes!, actualMinutes: a.actualMinutes! - b.actualMinutes! } };
}
