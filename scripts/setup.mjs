import { spawnSync } from "node:child_process";
import { accessSync, existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { createInterface as createPrompt } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { verifyRemote } from "./verify-remote.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const wranglerCli = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const generated = join(root, "wrangler.deploy.json");
const legacyDefaultWorker = "personal-task-mcp";
const tty = process.stdin.isTTY && process.stdout.isTTY;
const vars = process.env;
const insecureAccount = "Open Workers & Pages in Cloudflare and check that the selected account uses Workers Free.";
const subprocessEnv = { ...vars, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" };
for (const name of ["GOOGLE_CLIENT_SECRET", "TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "TASK_API_TOKEN"]) {
  delete subprocessEnv[name];
}

function wrangler(args, { capture = false, allowFailure = false } = {}) {
  const result = spawnSync(process.execPath, [wranglerCli, ...args], {
    cwd: root, env: subprocessEnv, encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status && !allowFailure) {
    if (capture && result.stderr) process.stderr.write(result.stderr);
    throw new Error("Wrangler command failed: " + args.slice(0, 3).join(" "));
  }
  return result;
}
function machineList(args) {
  const response = wrangler(args, { capture: true }).stdout.trim();
  const start = response.indexOf("[");
  const end = response.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("Wrangler did not return the expected resource list.");
  return JSON.parse(response.slice(start, end + 1));
}
async function input(name, prompt) {
  if (vars[name]?.trim()) return vars[name].trim();
  if (!tty) throw new Error("Set " + name + " or run npm run deploy in an interactive terminal.");
  const rl = createPrompt({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(prompt + " ")).trim(); }
  finally { rl.close(); }
}
async function password(name, prompt) {
  if (vars[name]?.trim()) return vars[name].trim();
  if (!tty) throw new Error("Set " + name + " in the deployment environment.");
  process.stdout.write(prompt + " ");
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return await new Promise((resolve, reject) => {
    let text = "";
    const onKey = (value, key) => {
      if (key?.name === "return" || key?.name === "enter" || (key?.ctrl && key.name === "c")) {
        process.stdin.off("keypress", onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdout.write("\n");
        if (key.ctrl) reject(new Error("Setup cancelled."));
        else resolve(text.trim());
      } else if (key?.name === "backspace") text = text.slice(0, -1);
      else if (value && !key?.ctrl && !key?.meta) text += value;
    };
    process.stdin.on("keypress", onKey);
  });
}
async function run() {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Install Node.js 24 or newer.");
  try { accessSync(wranglerCli); } catch { throw new Error("Run npm ci before deploying."); }
  const auth = wrangler(["whoami"], { capture: true, allowFailure: true });
  if (auth.status !== 0) {
    if (!tty) throw new Error("Cloudflare login is unavailable. Run npx wrangler login interactively or configure a scoped Cloudflare API token.");
    wrangler(["login"]);
    wrangler(["whoami"]);
  }
  console.log(insecureAccount + " Setup does not change your Cloudflare plan.");
  const slug = await input("CLOUDFLARE_SUBDOMAIN", "Your existing workers.dev subdomain prefix (Workers & Pages dashboard):");
  const validSlug = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!validSlug.test(slug) || (vars.TASK_WORKER_NAME && !validSlug.test(vars.TASK_WORKER_NAME))) {
    throw new Error("Use valid lowercase Worker and workers.dev names.");
  }
  const config = JSON.parse(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
  const previous = existsSync(generated) ? JSON.parse(readFileSync(generated, "utf8")) : null;
  let databases = machineList(["d1", "list", "--json"]);
  let namespaces = machineList(["kv", "namespace", "list"]);
  const savedDatabase = databases.find(db => db.uuid === previous?.d1_databases?.find(binding => binding.binding === "DB")?.database_id);
  const savedNamespace = namespaces.find(namespace => namespace.id === previous?.kv_namespaces?.find(binding => binding.binding === "OAUTH_KV")?.id);
  const savedWorker = previous?.name && validSlug.test(previous.name) && (savedDatabase || savedNamespace) &&
    previous.vars?.PUBLIC_ORIGIN === "https://" + previous.name + "." + slug + ".workers.dev" ? previous.name : undefined;
  // The original default OAuth namespace also identifies upgrades from a fresh checkout or CI run.
  const hasLegacyDeployment = namespaces.some(namespace => namespace.title === legacyDefaultWorker + "-oauth");
  const name = vars.TASK_WORKER_NAME || savedWorker || (hasLegacyDeployment ? legacyDefaultWorker : config.name);
  const origin = "https://" + name + "." + slug + ".workers.dev";
  console.log("Actloom Worker: " + origin);
  console.log("Google Web application authorized redirect URI: " + origin + "/auth/google/callback");
  const allowed = vars.ALLOW_SIGNUPS === "true";
  const owner = allowed ? vars.OWNER_EMAIL || "" : await input("OWNER_EMAIL", "Authorized Google email:");
  if (!allowed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner)) throw new Error("Enter a valid owner email.");
  const clientId = await input("GOOGLE_CLIENT_ID", "Google Web application client ID:");
  if (!clientId.endsWith(".apps.googleusercontent.com")) throw new Error("Use the client ID for a Google Web application.");
  const clientSecret = await password("GOOGLE_CLIENT_SECRET", "Google client secret (hidden):");
  if (!clientSecret) throw new Error("A Google client secret is required.");

  const optional = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_USERNAME", "TELEGRAM_WEBHOOK_SECRET"];
  if (optional.some(name => vars[name]) && !optional.every(name => vars[name])) {
    throw new Error("Supply all three Telegram settings or omit them.");
  }
  const dbName = vars.TASK_DATABASE_NAME || (name === savedWorker ? savedDatabase?.name : undefined) || name + "-data";
  const kvName = (name === savedWorker ? savedNamespace?.title : undefined) || name + "-oauth";
  if (!databases.some(db => db.name === dbName)) {
    wrangler(["d1", "create", dbName, "--no-update-config"]);
    databases = machineList(["d1", "list", "--json"]);
  }
  const databaseId = databases.find(db => db.name === dbName)?.uuid;
  if (!namespaces.some(namespace => namespace.title === kvName)) {
    wrangler(["kv", "namespace", "create", kvName, "--no-update-config"]);
    namespaces = machineList(["kv", "namespace", "list"]);
  }
  const namespaceId = namespaces.find(namespace => namespace.title === kvName)?.id;
  if (!databaseId || !namespaceId) throw new Error("Could not locate the D1 database and OAuth namespace.");
  config.name = name;
  if (vars.CLOUDFLARE_ACCOUNT_ID) config.account_id = vars.CLOUDFLARE_ACCOUNT_ID;
  config.vars = { PUBLIC_ORIGIN: origin, GOOGLE_CLIENT_ID: clientId, ALLOW_SIGNUPS: String(allowed),
    ...(vars.TELEGRAM_BOT_USERNAME ? { TELEGRAM_BOT_USERNAME: vars.TELEGRAM_BOT_USERNAME } : {}) };
  config.d1_databases[0] = { ...config.d1_databases[0], database_name: dbName, database_id: databaseId };
  config.kv_namespaces[0].id = namespaceId;
  writeFileSync(generated, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  wrangler(["d1", "migrations", "apply", dbName, "--remote", "--config", generated]);
  const directory = mkdtempSync(join(tmpdir(), "actloom-deploy-"));
  const secretPath = join(directory, "bindings.json");
  try {
    writeFileSync(secretPath, JSON.stringify({
      GOOGLE_CLIENT_SECRET: clientSecret, ...(owner ? { OWNER_EMAIL: owner } : {}),
      ...(vars.TELEGRAM_BOT_TOKEN ? { TELEGRAM_BOT_TOKEN: vars.TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: vars.TELEGRAM_WEBHOOK_SECRET } : {}),
    }), { mode: 0o600, flag: "wx" });
    wrangler(["deploy", "--config", generated, "--secrets-file", secretPath, "--no-autoconfig"]);
  } finally {
    rmSync(secretPath, { force: true });
    rmdirSync(directory);
  }
  for (let attempt = 0; ; attempt++) {
    try { await verifyRemote(origin, vars.TASK_API_TOKEN); break; }
    catch (error) {
      if (attempt === 3) throw error;
      await pause(1500 * (attempt + 1));
    }
  }
  console.log("\nConnect Actloom to your AI assistant at " + origin + "/mcp");
  console.log("Select OAuth and automatic registration, then approve Google sign-in. See README.md for client permissions and Telegram setup.");
}
await run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
