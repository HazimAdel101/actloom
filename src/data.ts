import { z } from "zod";
import { all, audit, conflict, first, invalid, paging, run, stmt, uid, type Env, type Session } from "./db";
import { iso, taskInput } from "./schema";
import { createTasks, detail, type TaskRow } from "./tasks";

const columns = ["title", "description", "status", "priority", "startDate", "dueDate", "dueTime", "timezone",
  "estimateMinutes", "actualMinutes", "projectId", "parentId", "tags", "checklist", "notes"] as const;
const formula = /^[\s]*[=+\-@\t\r]/;
function cell(value: unknown) {
  if (value === null || value === undefined) return "";
  const raw = typeof value === "object" ? JSON.stringify(value) : String(value);
  const safe = typeof value === "string" && (formula.test(raw) || raw.startsWith("'")) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}
function splitCsv(value: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (value[index + 1] === '"') { field += '"'; index++; }
      else { quoted = false; closed = true; }
    } else if (char === "," || char === "\n" || char === "\r") {
      row.push(field); field = ""; closed = false;
      if (char !== ",") {
        if (char === "\r" && value[index + 1] === "\n") index++;
        rows.push(row); row = [];
      }
    } else if (char === '"' && !field && !closed) quoted = true;
    else {
      if (closed || char === '"') throw invalid("CSV contains an invalid quoted field.");
      field += char;
    }
    if (rows.length > 9) throw invalid("Import up to 8 tasks per request.");
  }
  if (quoted) throw invalid("CSV has an unterminated quoted field.");
  if (row.length || field || closed) rows.push([...row, field]);
  return rows;
}
function readCsv(content: string) {
  const [header, ...rows] = splitCsv(content.replace(/^\uFEFF/, ""));
  if (!header || !header.includes("title") || new Set(header).size !== header.length ||
      header.some(label => !columns.some(column => column === label))) throw invalid("CSV requires a title column and known task field headers.");
  return rows.filter(row => row.some(Boolean)).map(row => {
    if (row.length !== header.length) throw invalid("CSV rows must have the same number of fields as the header.");
    return Object.fromEntries(header.flatMap((column, index) => {
      let value = row[index];
      if (!value) return [];
      if (value.startsWith("'") && (value[1] === "'" || formula.test(value.slice(1)))) value = value.slice(1);
      if (column === "tags" || column === "checklist") {
        try { return [[column, JSON.parse(value)]]; } catch { throw invalid("CSV tags and checklist must be JSON arrays."); }
      }
      if (column === "estimateMinutes" || column === "actualMinutes") return [[column, Number(value)]];
      return [[column, value]];
    }));
  });
}
export async function importTasks(s: Session, input: { format: "json" | "csv"; data: unknown; idempotencyKey: string }) {
  let data: unknown = input.data;
  try {
    if (input.format === "csv") {
      if (typeof data !== "string") throw invalid("CSV import requires a CSV string.");
      data = readCsv(data);
    } else if (typeof data === "string") data = JSON.parse(data);
  } catch (error) {
    if (error instanceof SyntaxError) throw invalid("The JSON import is invalid.");
    throw error;
  }
  if (Array.isArray(data)) {
    data = data.map(row => {
      if (!row || typeof row !== "object" || !("id" in row)) return row;
      const knownExport = ["id","dueAt","seriesId","occurrence","completedAt","createdAt","updatedAt","archivedAt","deletedAt","revision","overdue"];
      return Object.fromEntries(Object.entries(row).filter(([key]) => !knownExport.includes(key)));
    });
  }
  const parsed = z.array(taskInput).min(1).max(8).safeParse(data);
  if (!parsed.success) throw invalid("Import must contain 1–8 valid tasks. " +
    parsed.error.issues.slice(0, 4).map(issue => issue.path.join(".") + " " + issue.message).join("; "));
  return { items: await createTasks(s, parsed.data, "import:" + input.idempotencyKey) };
}
export async function exportTasks(s: Session, format: "json" | "csv", limit: number, offset: number) {
  const rows = await all<TaskRow>(s.env, "SELECT * FROM tasks WHERE user_id=? ORDER BY id LIMIT ? OFFSET ?", uid(s), limit + 1, offset);
  const { items, nextOffset } = paging(rows.map(row => detail(row, s.now)), limit, offset);
  return format === "json" ? { format, items, nextOffset } :
    { format, csv: [columns.join(","), ...items.map(row => columns.map(column => cell(row[column])).join(","))].join("\r\n") + "\r\n", nextOffset };
}
const exportQueries = {
  tasks: "SELECT * FROM tasks WHERE user_id=? ORDER BY id",
  projects: "SELECT * FROM projects WHERE user_id=? ORDER BY id",
  dependencies: "SELECT * FROM dependencies WHERE user_id=? ORDER BY task_id,prerequisite_id",
  series: "SELECT * FROM series WHERE user_id=? ORDER BY id",
  reminders: "SELECT * FROM reminders WHERE user_id=? ORDER BY id",
  deliveries: "SELECT * FROM deliveries WHERE user_id=? ORDER BY id",
  activity: "SELECT * FROM activity WHERE user_id=? ORDER BY seq",
  schedule: "SELECT * FROM notification_schedules WHERE user_id=? ORDER BY kind",
  requests: "SELECT * FROM requests WHERE user_id=? ORDER BY key",
  credentials: "SELECT id,label,created_at,expires_at FROM personal_tokens WHERE user_id=? ORDER BY id",
} as const;
export async function exportAccount(s: Session, section: keyof typeof exportQueries | "account", limit: number, offset: number) {
  if (section === "account") return { section, items: [{
    id: uid(s), email: s.account.email, createdAt: iso(s.account.created_at),
    preferences: JSON.parse(s.account.preferences), telegramChatId: s.account.telegram_chat,
  }], nextOffset: null };
  const rows = await all(s.env, exportQueries[section] + " LIMIT ? OFFSET ?", uid(s), limit + 1, offset);
  return { section, ...paging(rows, limit, offset) };
}
export async function deleteAccount(s: Session) {
  await run(s.env, "DELETE FROM accounts WHERE id=?", uid(s));
  return { deleted: true };
}
export async function clearSessions(s: Session) {
  await s.env.DB.batch([
    stmt(s.env, "UPDATE accounts SET auth_epoch=? WHERE id=?", crypto.randomUUID(), uid(s)),
    stmt(s.env, "DELETE FROM personal_tokens WHERE user_id=?", uid(s)), audit(s, null, "sessions_revoked"),
  ]);
  return { revoked: true };
}
const digest = async (token: string) => {
  const hashed = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(hashed), byte => byte.toString(16).padStart(2, "0")).join("");
};
export async function createToken(s: Session, label: string, days: number) {
  if (s.token?.startsWith("tm_")) throw conflict("Use an OAuth session to create a personal access token.");
  const token = "tm_" + crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const id = crypto.randomUUID();
  const expiresAt = s.now + days * 86400000;
  await run(s.env, `INSERT INTO personal_tokens(id,user_id,digest,label,created_at,expires_at)
    SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM personal_tokens WHERE user_id=? AND expires_at>?)<10`,
  id, uid(s), await digest(token), label, s.now, expiresAt, uid(s), s.now).then(result => {
    if (!result.meta.changes) throw conflict("Revoke a token before creating another. Up to 10 active tokens are allowed.");
  });
  return { id, token, expiresAt: iso(expiresAt) };
}
export async function lookupToken(env: Env, token: string) {
  if (!/^tm_[a-f0-9]{64}$/.test(token)) return null;
  return first<{ userId: string; epoch: string }>(env, `SELECT a.id userId,a.auth_epoch epoch FROM personal_tokens p JOIN accounts a
    ON a.id=p.user_id WHERE p.digest=? AND p.expires_at>?`, await digest(token), Date.now());
}
export async function revokeToken(s: Session, id: string) {
  const result = await run(s.env, "DELETE FROM personal_tokens WHERE user_id=? AND id=?", uid(s), id);
  return { revoked: result.meta.changes === 1 };
}
