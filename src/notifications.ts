import { z } from "zod";
import { productName } from "./brand";
import { all, audit, body, first, guard, invalid, missing, paging, preferences, run, stmt, uid, type Account, type Env, type Session } from "./db";
import { addDays, iso, localDate, reminderInput, startOfWeek, timestamp, weekdayOf, zonedTime, type Preferences } from "./schema";
import { task } from "./tasks";

type ReminderInput = z.infer<typeof reminderInput>;
interface Reminder {
  id: string; user_id: string; task_id: string | null; next_at: number | null;
  offset_minutes: number | null; repeat_minutes: number | null; message: string | null;
  cancelled: number; revision: number;
}
interface Delivery {
  id: string; user_id: string; kind: string; scheduled_at: number; next_at: number | null;
  message: string; status: string; attempts: number; sent_at: number | null; last_error: string | null;
}
type Digest = keyof Preferences["notifications"];
const minute = 60000;
export function telegramEnabled(env: Env) {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET &&
    env.TELEGRAM_BOT_USERNAME && /^[a-zA-Z0-9_]{5,32}$/.test(env.TELEGRAM_BOT_USERNAME));
}
async function reminder(s: Session, id: string) {
  const row = await first<Reminder>(s.env, "SELECT * FROM reminders WHERE user_id=? AND id=?", uid(s), id);
  if (!row) throw missing("Reminder");
  return row;
}
const reminderView = (row: Reminder) => ({
  id: row.id, taskId: row.task_id, nextAt: iso(row.next_at), minutesBefore: row.offset_minutes,
  repeatMinutes: row.repeat_minutes, message: row.message, cancelled: Boolean(row.cancelled), revision: row.revision,
});
export async function saveReminder(s: Session, input: ReminderInput, id?: string) {
  const target = input.taskId ? await task(s, input.taskId) : null;
  if (target && (target.deleted_at !== null || target.archived_at !== null)) throw missing("Active task");
  const prior = id ? await reminder(s, id) : null;
  const next = input.at ? timestamp(input.at) : target?.due_at != null ?
    target.due_at - input.minutesBefore! * minute : null;
  if (next === null) throw invalid("Set a task deadline before creating a deadline-relative reminder.");
  if (next < s.now - minute) throw invalid("Choose a reminder time in the future.");
  const reminderId = id ?? crypto.randomUUID();
  const statements = prior ? [
    stmt(s.env, `UPDATE reminders SET task_id=?,next_at=?,offset_minutes=?,repeat_minutes=?,message=?,
      cancelled=0,revision=revision+1 WHERE user_id=? AND id=? AND revision=?`,
    input.taskId ?? null, next, input.minutesBefore ?? null, input.repeatMinutes ?? null, input.message ?? null, uid(s), reminderId, prior.revision),
    guard(s.env), cancelPending(s, reminderId),
  ] : [stmt(s.env, `INSERT INTO reminders(id,user_id,task_id,next_at,offset_minutes,repeat_minutes,message)
    VALUES(?,?,?,?,?,?,?)`, reminderId, uid(s), input.taskId ?? null, next, input.minutesBefore ?? null, input.repeatMinutes ?? null, input.message ?? null)];
  await s.env.DB.batch([...statements, audit(s, input.taskId ?? null, prior ? "reminder_update" : "reminder_create", { reminderId })]);
  return { ...reminderView(await reminder(s, reminderId)), channel: s.account.telegram_chat && telegramEnabled(s.env) ? "telegram" : null };
}
const cancelPending = (s: Session, id: string) => stmt(s.env,
  "UPDATE deliveries SET status='cancelled',next_at=NULL WHERE user_id=? AND reminder_id=? AND status='pending'", uid(s), id);
export async function changeReminder(s: Session, id: string, snoozeUntil?: string) {
  const row = await reminder(s, id);
  const next = snoozeUntil ? timestamp(snoozeUntil) : null;
  if (next !== null && next <= s.now) throw invalid("Snooze time must be in the future.");
  await s.env.DB.batch([
    stmt(s.env, `UPDATE reminders SET next_at=?,cancelled=?,revision=revision+1 WHERE user_id=? AND id=? AND revision=?`,
    next, next === null ? 1 : 0, uid(s), id, row.revision), guard(s.env), cancelPending(s, id),
    audit(s, row.task_id, next === null ? "reminder_cancel" : "reminder_snooze", { reminderId: id }),
  ]);
  return reminderView(await reminder(s, id));
}
export async function listReminders(s: Session, limit: number, offset: number, taskId?: string) {
  if (taskId) await task(s, taskId);
  const rows = await all<Reminder>(s.env, `SELECT * FROM reminders WHERE user_id=? ${taskId ? "AND task_id=?" : ""}
    ORDER BY cancelled,next_at NULLS LAST,id LIMIT ? OFFSET ?`, uid(s), ...(taskId ? [taskId] : []), limit + 1, offset);
  return paging(rows.map(reminderView), limit, offset);
}
export async function deliveries(s: Session, limit: number, offset: number) {
  const rows = await all<Delivery>(s.env, "SELECT * FROM deliveries WHERE user_id=? ORDER BY scheduled_at DESC,id LIMIT ? OFFSET ?", uid(s), limit + 1, offset);
  return paging(rows.map(row => ({ id: row.id, kind: row.kind, scheduledAt: iso(row.scheduled_at), sentAt: iso(row.sent_at),
    status: row.status, attempts: row.attempts, lastError: row.last_error })), limit, offset);
}
export function nextDigest(kind: Digest, p: Preferences, now: number) {
  const clock = p.notifications[kind];
  if (!clock) return null;
  const today = localDate(now, p.timezone);
  let day = today;
  if (kind === "weekly") day = addDays(today, (p.firstWeekday - weekdayOf(today) + 7) % 7);
  const time = zonedTime(day, clock, p.timezone);
  return time > now ? time : zonedTime(addDays(day, kind === "weekly" ? 7 : 1), clock, p.timezone);
}
export function configureDigests(env: Env, user: string, p: Preferences, now: number, linked: boolean) {
  return (["daily", "weekly", "overdue"] as const).map(kind => {
    const next = linked ? nextDigest(kind, p, now) : null;
    return next === null ? stmt(env, "DELETE FROM notification_schedules WHERE user_id=? AND kind=?", user, kind) :
      stmt(env, `INSERT INTO notification_schedules VALUES(?,?,?) ON CONFLICT(user_id,kind) DO UPDATE SET next_at=excluded.next_at`,
        user, kind, next);
  });
}
export async function beginTelegram(s: Session) {
  if (!telegramEnabled(s.env)) throw invalid("Telegram has not been configured for this deployment.");
  const code = crypto.randomUUID().replaceAll("-", "");
  await run(s.env, "UPDATE accounts SET link_code=?,link_expires=? WHERE id=?", code, s.now + 10 * minute, uid(s));
  return { link: "https://t.me/" + s.env.TELEGRAM_BOT_USERNAME + "?start=" + code, expiresInMinutes: 10,
    instruction: `Open the link privately and press Start in Telegram to link ${productName}.` };
}
export async function unlinkTelegram(s: Session) {
  await s.env.DB.batch([
    stmt(s.env, "UPDATE accounts SET telegram_chat=NULL,link_code=NULL,link_expires=NULL WHERE id=?", uid(s)),
    stmt(s.env, "DELETE FROM notification_schedules WHERE user_id=?", uid(s)),
    stmt(s.env, "UPDATE deliveries SET status='cancelled',next_at=NULL WHERE user_id=? AND status='pending'", uid(s)),
  ]);
  return { connected: false };
}
export async function telegramWebhook(request: Request, env: Env) {
  if (!telegramEnabled(env) || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response(null, { status: 404 });
  }
  const shape = z.object({ message: z.object({
    chat: z.object({ id: z.number().int().safe(), type: z.literal("private") }),
    text: z.string().max(4096),
  }) });
  const parsed = shape.safeParse(await body(request, 16384));
  if (!parsed.success) return new Response(null, { status: 204 });
  const match = /^\/start(?:@[A-Za-z0-9_]+)? ([a-f0-9]{32})$/.exec(parsed.data.message.text);
  if (!match) return new Response(null, { status: 204 });
  const now = Date.now();
  const account = await first<Account>(env, "SELECT * FROM accounts WHERE link_code=? AND link_expires>?", match[1], now);
  if (!account) return new Response(null, { status: 204 });
  const chat = String(parsed.data.message.chat.id);
  const other = await first(env, "SELECT id FROM accounts WHERE telegram_chat=? AND id<>?", chat, account.id);
  if (other) return new Response(null, { status: 204 });
  try {
    await env.DB.batch([
      stmt(env, "UPDATE accounts SET telegram_chat=?,link_code=NULL,link_expires=NULL WHERE id=? AND link_code=?",
        chat, account.id, match[1]), guard(env),
      ...configureDigests(env, account.id, preferences(account), now, true),
    ]);
  } catch (error) {
    if (!(error instanceof Error) || !/UNIQUE constraint|CHECK constraint/.test(error.message)) throw error;
  }
  return new Response(null, { status: 204 });
}
function delivery(env: Env, input: { id: string; user: string; reminderId?: string; kind: string; at: number; now: number; message: string; linked: boolean }) {
  return stmt(env, `INSERT INTO deliveries(id,user_id,reminder_id,kind,scheduled_at,next_at,message,status)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, input.id, input.user, input.reminderId ?? null, input.kind,
  input.at, input.linked ? input.now : null, input.message, input.linked ? "pending" : "unconfigured");
}
async function enqueueReminders(env: Env, now: number) {
  const rows = await all<Reminder & { title: string | null; suppressed: number; telegram_chat: string | null }>(env,
    `SELECT r.*,t.title,a.telegram_chat,COALESCE(t.deleted_at IS NOT NULL OR t.archived_at IS NOT NULL OR
      t.completed_at IS NOT NULL OR t.status='Cancelled',0) suppressed
      FROM reminders r JOIN accounts a ON a.id=r.user_id LEFT JOIN tasks t ON t.id=r.task_id
      WHERE r.cancelled=0 AND r.next_at<=? ORDER BY r.next_at LIMIT 6`, now);
  for (const row of rows) {
    const at = row.next_at!;
    const frequency = (row.repeat_minutes ?? 0) * minute;
    const next = frequency && !row.suppressed ? at + (Math.floor((now - at) / frequency) + 1) * frequency : null;
    try {
      await env.DB.batch([
        stmt(env, "UPDATE reminders SET next_at=?,revision=revision+1 WHERE id=? AND user_id=? AND revision=? AND cancelled=0",
          next, row.id, row.user_id, row.revision), guard(env),
        ...(row.suppressed ? [] : [delivery(env, { id: "reminder:" + row.id + ":" + at, user: row.user_id,
          reminderId: row.id, kind: "reminder", at, now, message: row.message ?? "Reminder: " + (row.title ?? "Scheduled reminder"),
          linked: Boolean(row.telegram_chat) && telegramEnabled(env) })]),
      ]);
    } catch { console.warn("Reminder enqueue deferred"); }
  }
}
async function enqueueDigests(env: Env, now: number) {
  const rows = await all<Account & { kind: Digest; next_at: number }>(env, `SELECT a.*,n.kind,n.next_at
    FROM notification_schedules n JOIN accounts a ON a.id=n.user_id WHERE n.next_at<=? ORDER BY n.next_at LIMIT 2`, now);
  for (const row of rows) {
    try {
      const p = preferences(row);
      const today = localDate(now, p.timezone);
      const week = startOfWeek(addDays(today, -1), p.firstWeekday);
      const kind = row.kind;
      const result = kind === "weekly" ?
        await first<{ completed: number }>(env, `SELECT count(*) completed FROM tasks
          WHERE user_id=? AND deleted_at IS NULL AND completed_at>=? AND completed_at<?`, row.id,
        zonedTime(week, "00:00", p.timezone), zonedTime(addDays(week, 7), "00:00", p.timezone)) :
        await first<{ pending: number; titles: string | null }>(env, `SELECT count(*) pending,group_concat(title,char(10)) titles
          FROM (SELECT title FROM tasks WHERE user_id=? AND deleted_at IS NULL AND archived_at IS NULL AND
          completed_at IS NULL AND status<>'Cancelled' AND ${kind === "daily" ? "due_date=?" : "due_at<=?"}
          ORDER BY due_date,due_time LIMIT 8)`, row.id, kind === "daily" ? today : now);
      const pending = result && "pending" in result ? result.pending : 0;
      const message = kind === "weekly" ? "Weekly progress: " + (result && "completed" in result ? result.completed : 0) + " tasks completed." :
        (kind === "daily" ? "Tasks due today" : "Overdue tasks") + (pending ? ":\n" + (result && "titles" in result ? result.titles : "") : ": none.");
      const next = nextDigest(kind, p, now);
      await env.DB.batch([
        next === null ? stmt(env, "DELETE FROM notification_schedules WHERE user_id=? AND kind=? AND next_at=?", row.id, kind, row.next_at) :
          stmt(env, "UPDATE notification_schedules SET next_at=? WHERE user_id=? AND kind=? AND next_at=?", next, row.id, kind, row.next_at),
        guard(env),
        ...(kind === "overdue" && !pending ? [] : [delivery(env, {
          id: kind + ":" + row.id + ":" + row.next_at, user: row.id, kind, at: row.next_at, now, message,
          linked: Boolean(row.telegram_chat) && telegramEnabled(env),
        })]),
      ]);
    } catch { console.warn("Summary enqueue deferred"); }
  }
}
export async function sendDeliveries(env: Env, now: number) {
  await run(env, `UPDATE deliveries SET status='uncertain',next_at=NULL,last_error='claim_expired'
    WHERE id IN (SELECT id FROM deliveries WHERE status='sending' AND next_at<=? LIMIT 20)`, now);
  if (!telegramEnabled(env)) return;
  await run(env, `UPDATE deliveries SET status='cancelled',next_at=NULL WHERE id IN (
    SELECT d.id FROM deliveries d JOIN reminders r ON r.id=d.reminder_id LEFT JOIN tasks t ON t.id=r.task_id
      WHERE d.status='pending' AND d.next_at<=? AND (r.cancelled=1 OR t.deleted_at IS NOT NULL OR
      t.archived_at IS NOT NULL OR t.completed_at IS NOT NULL OR t.status='Cancelled') LIMIT 20)`, now);
  const rows = await all<Delivery & { telegram_chat: string | null }>(env, `SELECT d.*,a.telegram_chat
    FROM deliveries d JOIN accounts a ON a.id=d.user_id WHERE d.status='pending' AND d.next_at<=?
    ORDER BY d.next_at,d.id LIMIT 5`, now);
  const usedChats = new Set<string>();
  for (const row of rows) {
    const chat = row.telegram_chat;
    if (!chat) {
      await run(env, "UPDATE deliveries SET status='unconfigured',next_at=NULL WHERE id=? AND status='pending'", row.id);
      continue;
    }
    if (usedChats.has(chat)) continue;
    const claimed = await run(env, `UPDATE deliveries SET status='sending',attempts=attempts+1,next_at=?
      WHERE id=? AND status='pending' AND next_at=?`, now + 5 * minute, row.id, row.next_at);
    if (claimed.meta.changes !== 1) continue;
    usedChats.add(chat);
    let status = "uncertain";
    let reason: string | null = "transport";
    let next: number | null = null;
    const sent = row.attempts + 1;
    try {
      const text = `${productName}\n\n${row.message}`.slice(0, 4000);
      const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(7000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text }),
      });
      const telegram = await response.json() as { ok?: boolean; parameters?: { retry_after?: number } };
      if (response.ok && telegram.ok === true) { status = "sent"; reason = null; }
      else if ((response.status === 429 || (response.status >= 500 && telegram.ok === false)) && sent < 5) {
        status = "pending"; reason = response.status === 429 ? "rate_limited" : "telegram_retry";
        next = now + Math.max(60 * 2 ** sent, Number(telegram.parameters?.retry_after) || 0) * 1000;
      } else if (telegram.ok === false) { status = "failed"; reason = "telegram_" + response.status; }
    } catch { /* An ambiguous outcome is recorded without resending the message. */ }
    await run(env, "UPDATE deliveries SET status=?,next_at=?,sent_at=?,last_error=? WHERE id=? AND status='sending' AND attempts=?",
      status, next, status === "sent" ? now : null, reason, row.id, sent);
  }
}
export async function processNotifications(env: Env, now: number) {
  await enqueueReminders(env, now);
  await enqueueDigests(env, now);
  await sendDeliveries(env, now);
}
