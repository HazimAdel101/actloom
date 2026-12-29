const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const origin = process.env.TASK_SERVICE_URL;
if (!token || !secret || !origin?.startsWith("https://") || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
  console.error("Set TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and HTTPS TASK_SERVICE_URL.");
  process.exit(1);
}
try {
  const endpoint = new URL("/telegram/webhook", origin);
  const response = await fetch("https://api.telegram.org/bot" + token + "/setWebhook", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: endpoint.href, secret_token: secret, allowed_updates: ["message"], max_connections: 1 }),
  });
  const result = await response.json();
  if (!response.ok || result.ok !== true) throw new Error("Telegram rejected the webhook configuration.");
  console.log("Telegram accepted the Actloom webhook. Call manage_telegram with action link, then open the link privately and press Start.");
} catch {
  console.error("Webhook setup failed. Check your bot token, webhook secret and deployment URL.");
  process.exitCode = 1;
}
