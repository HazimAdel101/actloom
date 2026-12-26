import { z } from "zod";
import { Temporal } from "@js-temporal/polyfill";

export const strict = z.strictObject;
export const id = z.uuid();
export const date = z.iso.date();
export const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const instant = z.iso.datetime({ offset: true });
export const timezone = z.string().max(80).refine(value => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}, "Use an IANA timezone such as Africa/Cairo.");
const name = z.string().trim().min(1).max(80);
const text = z.string().max(8000);
const tags = z.array(name).max(20);
const minutes = z.int().min(0).max(525600);
const weekday = z.int().min(1).max(7);
export const key = z.string().min(8).max(128).describe("Stable key for retrying the same request. Reuse only for that exact request.");
export const page = {
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).max(10000).optional(),
};
export const taskFields = {
  title: z.string().trim().min(1).max(240),
  description: text.nullable().optional(),
  status: name.optional(),
  priority: name.optional(),
  startDate: date.nullable().optional(),
  dueDate: date.nullable().optional(),
  dueTime: time.nullable().optional(),
  timezone: timezone.optional(),
  estimateMinutes: minutes.nullable().optional(),
  actualMinutes: minutes.nullable().optional(),
  projectId: id.nullable().optional(),
  parentId: id.nullable().optional(),
  tags: tags.optional(),
  checklist: z.array(strict({ text: z.string().trim().min(1).max(240), done: z.boolean() })).max(50).optional(),
  notes: text.nullable().optional(),
};
export const taskInput = strict(taskFields);
export const taskPatch = taskInput.partial();
export const taskSelector = strict({ id: id.optional(), title: taskFields.title.optional() })
  .refine(value => Boolean(value.id) !== Boolean(value.title), "Supply exactly one task ID or exact title.");
export const onlyId = strict({ id });
export const filters = strict({
  ...page, query: z.string().trim().min(1).max(160).optional(),
  projectId: id.nullable().optional(), status: name.optional(), priority: name.optional(),
  tags: tags.optional(), from: date.optional(), to: date.optional(),
  startFrom: date.optional(), startTo: date.optional(),
  completedFrom: date.optional(), completedTo: date.optional(), parentId: id.nullable().optional(),
  dependencyId: id.optional(), overdue: z.boolean().optional(), recurring: z.boolean().optional(),
  blocked: z.boolean().optional(), pending: z.boolean().optional(),
  includeStarting: z.boolean().optional().describe("Match start dates within from/to as well as due dates."),
  archived: z.boolean().optional(), deleted: z.boolean().optional(),
  sort: z.enum(["due", "recent", "title", "completed"]).optional(),
});
export const projectInput = strict({
  name, description: text.nullable().optional(), status: name.optional(),
  startDate: date.nullable().optional(), targetDate: date.nullable().optional(),
  notes: text.nullable().optional(), tags: tags.optional(),
});
export const rule = strict({
  frequency: z.enum(["daily", "weekly", "monthly", "yearly"]),
  interval: z.int().min(1).max(365).optional(),
  mode: z.enum(["fixed", "after_completion"]),
  weekdays: z.array(weekday).min(1).max(7).optional(),
}).refine(value => !value.weekdays || (value.frequency === "weekly" && value.mode === "fixed"),
  "Specific weekdays are available for fixed weekly recurrence.");
export const reminderInput = strict({
  taskId: id.optional(), at: instant.optional(),
  minutesBefore: z.int().min(0).max(43200).optional(),
  repeatMinutes: z.int().min(5).max(525600).nullable().optional(),
  message: z.string().trim().min(1).max(500).nullable().optional(),
}).refine(value => Number(value.at !== undefined) + Number(value.minutesBefore !== undefined) === 1 &&
  (value.minutesBefore === undefined || Boolean(value.taskId)), "Supply at or minutesBefore with a task ID.");
export const range = strict({ from: date, to: date, projectId: id.optional() })
  .refine(value => value.from <= value.to, "Start date must be on or before the end date.");
const names = z.array(name).min(1).max(30).refine(values =>
  new Set(values.map(value => value.toLowerCase())).size === values.length, "Names must be unique.");
export const preferencesInput = strict({
  timezone, language: z.enum(["ar", "en"]), dateFormat: z.enum(["YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY"]),
  firstWeekday: weekday, defaultPriority: name, defaultStatus: name, defaultProjectId: id.nullable(),
  workingDays: z.array(weekday).max(7), workingHours: strict({ start: time, end: time }),
  planningNotes: z.string().max(2000), statuses: names, priorities: names,
  defaultReminderMinutes: z.array(z.int().min(0).max(43200)).max(8),
  notifications: strict({ daily: time.nullable(), weekly: time.nullable(), overdue: time.nullable() }),
});
export type Preferences = z.infer<typeof preferencesInput>;
export const defaultPreferences: Preferences = {
  timezone: "UTC", language: "en", dateFormat: "YYYY-MM-DD", firstWeekday: 1,
  defaultPriority: "No Priority", defaultStatus: "Inbox", defaultProjectId: null,
  workingDays: [1, 2, 3, 4, 5], workingHours: { start: "09:00", end: "17:00" }, planningNotes: "",
  statuses: ["Inbox", "To Do", "In Progress", "Waiting", "Blocked", "Completed", "Cancelled"],
  priorities: ["Urgent", "High", "Medium", "Low", "No Priority"],
  defaultReminderMinutes: [], notifications: { daily: null, weekly: null, overdue: null },
};
export const timestamp = (value: string) => Temporal.Instant.from(value).epochMilliseconds;
export const iso = (value: number | null) => value === null ? null : new Date(value).toISOString();
export const localDate = (now: number, zone: string) =>
  Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate().toString();
export const addDays = (day: string, days: number) => Temporal.PlainDate.from(day).add({ days }).toString();
export const daysBetween = (from: string, to: string) => Temporal.PlainDate.from(from).until(to).days;
export const weekdayOf = (day: string) => Temporal.PlainDate.from(day).dayOfWeek;
export const zonedTime = (day: string, clock: string, zone: string) =>
  Temporal.PlainDateTime.from(day + "T" + clock).toZonedDateTime(zone, { disambiguation: "compatible" }).epochMilliseconds;
export const deadline = (day: string | null, clock: string | null, zone: string) =>
  day ? zonedTime(clock ? day : addDays(day, 1), clock ?? "00:00", zone) : null;
export const startOfWeek = (day: string, firstDay: number) => addDays(day, -((weekdayOf(day) - firstDay + 7) % 7));
