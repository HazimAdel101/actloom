# Actloom

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/actloom-logo-dark.png">
  <img src="public/brand/actloom-logo.png" alt="Actloom" width="220">
</picture>

**Turn conversations into action.**

Actloom is an AI-connected productivity platform that turns conversations with AI assistants into persistent tasks, structured plans, and automated reminders. Work from ChatGPT, Claude, or another compatible MCP client and run Actloom on your own Cloudflare account.

[Set up Actloom](SETUP.md) · [Connect an AI assistant](SETUP.md#5-connect-an-ai-assistant) · [REST API](#rest-endpoints) · [Investor brief](INVESTOR_BRIEF.md)

- Create, schedule, search, and complete tasks in conversation.
- Organize tasks into projects and use priorities, dependencies, recurring tasks, and workload views.
- Schedule reminders and optionally receive them through Telegram.

Google handles sign-in. Cloudflare D1 stores task data, Workers KV stores OAuth clients and grants, and one Cron Trigger runs background work. The Worker serves authenticated Streamable HTTP MCP and a versioned REST API.

## Quick Start

You need **Node.js 24 or newer**, a **Cloudflare Workers Free** account, a **Google Account**, and an MCP client. Claude documents one custom remote connector on its Free plan. A GitHub account is optional for CI. Telegram is optional for delivery.

For an existing installation, [upgrade the current deployment](SETUP.md#upgrade-an-existing-deployment) to keep its URL, records, and account sessions.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), open **Workers & Pages**, check that the account uses **Workers Free**, and claim your free **workers.dev** subdomain. For a new deployment under `my-account`, the default service URL is `https://actloom.my-account.workers.dev`. If you set `TASK_WORKER_NAME`, substitute that Worker name in every URL.
2. In [Google Auth Platform](https://console.cloud.google.com/auth/overview), create or select a project. Set the app name to **Actloom** under **Branding**, configure **Audience** (External for a personal Gmail account), then open **Clients → Create Client → Web application**. Under **Authorized redirect URIs**, add exactly `https://actloom.my-account.workers.dev/auth/google/callback`. Save the client ID and secret. Configure only basic Google sign-in access. Keep the owner email equal to the Google account you will use.
3. From this directory, run:

   ```sh
   npm ci
   npm run deploy
   ```

   If prompted, authorize Wrangler in your browser. Enter the workers.dev subdomain prefix, owner email, Google client ID, and client secret. The script uses your selected account, creates or reuses a D1 database and an OAuth KV namespace, writes an ignored `wrangler.deploy.json`, runs remote migrations, uploads secrets, deploys the Worker and its Cron Trigger, and checks public HTTPS, D1 health, discovery metadata, and the MCP authentication challenge. For multi-account logins, set `CLOUDFLARE_ACCOUNT_ID` first to select the intended account.

4. Add the printed **`https://…workers.dev/mcp`** URL as **Actloom** in Claude, an eligible ChatGPT workspace, or an MCP client. Select OAuth, pick automatic registration if asked, approve the connection on the Actloom consent page, then sign in with Google.
5. Ask your assistant to set your preferences, for example “Set my timezone to Africa/Cairo and my work week to Sunday through Thursday.” Then ask “Create a task to call Ahmed tomorrow at 10 AM.” In a new conversation with the connector enabled, ask for that task and mark it complete.

[Cloudflare workers.dev setup](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) · [Google OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect)

### Local development

```sh
npm ci
npm run db:local
npm run check
npm test
npm run dev
```

For local sign-in, copy `.dev.vars.example` to `.dev.vars`, fill in the Google settings and register `http://localhost:8787/auth/google/callback` in the Google client. Open the service via `http://localhost:8787` for this callback to match. D1 and KV persist locally in `.wrangler/state`. For a local scheduled invocation, with Wrangler dev running:

```sh
curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"
```

Use `curl.exe` for these examples in Windows PowerShell. Type checking, OpenAPI generation, and Workers-runtime tests require no external credentials. The test suite performs real OAuth code issuance and refresh with a locally simulated Google identity endpoint, stores data in local D1, and invokes real MCP protocol handlers. Telegram API responses are simulated in the test suite.

## Client connection and verification

| Client | Setup |
| --- | --- |
| Claude web or Desktop | Open **Settings → Connectors → Add custom connector**. Paste the MCP URL. Choose **OAuth** and **Automatic registration (DCR)**, or **Claude’s OAuth client (CIMD)** if offered. Connect, sign in, and enable the connector in the conversation. Free accounts are limited to one custom connector. |
| ChatGPT web | In an eligible workspace, open **Plugins → + → Add custom MCP server**. Enter the MCP URL, select **OAuth**, and select DCR or CIMD with a public OAuth client if prompted. Create the plugin, connect with Google and enable it in a new conversation. Business requires an admin or owner for creation. Enterprise/Edu supports delegated creation permissions. |
| Other assistants and agents | Use **Streamable HTTP** at `/mcp`. The protected resource advertises the authorization server. Choose OAuth with authorization-code PKCE (S256), DCR or CIMD, and refresh. Compatible custom clients may use a personal access token as an HTTP bearer credential. |

[Claude connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [ChatGPT plans and workspace permissions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [OpenAI OAuth integration](https://developers.openai.com/plugins/build/auth) · [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

Run the checks below against your deployment. The deploy script runs the first command’s public checks. Run the Inspector on a Node.js version it supports (currently 24.22.1+ on the Node 24 line).

```sh
npm run verify:remote -- https://actloom.my-account.workers.dev
npx @modelcontextprotocol/inspector --server-url https://actloom.my-account.workers.dev/mcp --transport http
```

In Inspector, connect using OAuth, list tools, and call `get_account_information`. Then call `create_task` with `{"task":{"title":"Integration check"},"idempotencyKey":"inspector-check-01"}`. Find it with `list_tasks`, complete it, then confirm it can be retrieved from your chosen assistant in a new conversation. If you have an authorized bearer credential, the included SDK verifier also supports `TASK_API_TOKEN` and `--write-smoke`. The write check creates, completes and soft-deletes a temporary task; its activity history remains. Cloud deployment, live Google and Telegram accounts, and an end-to-end natural-language run in ChatGPT or Claude require the respective account owner to complete setup and verify them.

[Official MCP Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector)

## Authentication and API

The Google client belongs to the deployment and is created once. Connected assistants register their own clients automatically. The app uses verified Google email and the stable Google account subject, initiates a browser-bound consent flow, validates downstream and upstream PKCE, and never stores Google access tokens. The OAuth server issues hour-long access tokens and rotating refresh tokens. Idle grants expire after 30 days. DCR client identities expire after 180 days; reconnect or recreate the client entry if needed. Use `revoke_account_sessions` to immediately invalidate all sessions and personal credentials through D1. Individual OAuth clients can revoke their own tokens at the advertised `revocation_endpoint`.

The default setup admits only the configured `OWNER_EMAIL`. Set `ALLOW_SIGNUPS=true` to opt into multiple Google users and omit `OWNER_EMAIL` on a new deployment. For an existing owner-restricted Worker, remove the old Cloudflare owner secret to enable broader sign-up:

```sh
npx wrangler secret delete OWNER_EMAIL --config wrangler.deploy.json
```

Google’s test-mode seven-day restriction exempts basic OIDC identity scopes. Google may remove an OAuth client after six months without use. If it does, restore or recreate the Google client and update the deployment secrets without changing the D1 binding. [Google audience rules](https://support.google.com/cloud/answer/15549945?hl=en) · [Google OAuth client inactivity policy](https://developers.google.com/identity/protocols/oauth2/policies)

### REST endpoints

Fetch **`/openapi.json`** from your Worker for the Actloom API specification with your deployment URL. The checked-in [OpenAPI specification](openapi.json) uses a placeholder server. REST accepts access tokens for the same protected resource as MCP. Supply `Authorization: Bearer <token>`. Use the OpenAPI document to discover resource routes and the typed `POST /mcp/api/v1/actions/<tool_name>` routes. Results use `{"ok":true,"data":…}`; failures include an error code and message. Forms are used only in the sign-in flow.

Examples using bash, with the service URL and a bearer credential in your local environment:

```sh
curl -fsS "$TASK_SERVICE_URL/mcp/api/v1/tasks?query=Ahmed&limit=10" \
  -H "Authorization: Bearer $TASK_API_TOKEN"
curl -fsS "$TASK_SERVICE_URL/mcp/api/v1/tasks" \
  -H "Authorization: Bearer $TASK_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"task":{"title":"Call Ahmed","dueDate":"2027-01-05","dueTime":"10:00"},"idempotencyKey":"call-ahmed-20270105"}'
```

To issue a personal access token, authenticate with an **OAuth access token** and `POST /mcp/api/v1/tokens` with `{"label":"Personal agent","expiresInDays":30}`. The token is shown once. The backend stores its digest. List credentials with `GET /mcp/api/v1/tokens` and revoke one with `DELETE /mcp/api/v1/tokens/{id}`. Keep tokens out of prompts, public files and command history. Write actions use IDs or uniquely matched titles. An ambiguous exact title returns candidates without mutating data. Task writes can include the last-read `revision`, and bulk changes roll back if an expected revision is stale.

### Tool conventions

- `list_tasks` covers search, advanced filters and pagination. `update_task` edits tags and checklists. `update_project` also archives, restores and soft-deletes projects. `update_recurring_task` supports pausing and resuming.
- Use the stored timezone for relative dates. The API accepts local ISO calendar dates and HH:mm due times, or an ISO timestamp with an explicit offset for reminders. A date-only deadline expires at the next local midnight. Across daylight saving gaps the clock moves forward by the gap. For an ambiguous repeated time, the earlier offset is used.
- Keep **To Do**, **Completed** and **Cancelled** as system statuses. Add or remove other statuses and priorities in preferences. Reassign existing tasks before removing a label they use. Priorities change only in a write that requests the change or through the initial default for a new task.
- Paginated tools return `nextOffset`. Create and import batches allow up to eight tasks. Reuse the same idempotency key for the same payload within seven days. Single REST creates may omit the key. Use a key for retries.
- `undo_last_change` restores the latest eligible task create or edit, including grouped task edits. Use the dedicated project, dependency, reminder or series tools to reverse changes in those areas. Soft-deleted tasks and projects remain recoverable until account deletion.
- Productivity cohorts contain tasks created, due, or completed within the inclusive date range. Completion rates exclude cancelled tasks. On-time rates use completed tasks that had a deadline. `get_completion_statistics` counts completions by the account’s timezone. Workload uses the start date when supplied, otherwise the due date. It reports unestimated tasks separately.
- Fixed series create separate occurrences on schedule. Completion-driven series schedule the next occurrence from the local completion date. Changing a series template applies to future occurrences. To revise one occurrence, edit that task by its ID. Monthly and yearly schedules clamp to the last valid day and return to the original anchor when the calendar permits.

## Telegram notifications

1. In Telegram, use [@BotFather](https://t.me/BotFather) to create a bot with the display name **Actloom**. You can also rename an existing bot and set its profile picture to the [Actloom symbol](public/brand/actloom-icon.png). Save the **token** and its **username without @**. Generate a webhook secret from your terminal:

   ```sh
   node -p "require('node:crypto').randomBytes(32).toString('hex')"
   ```

2. Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, and `TELEGRAM_WEBHOOK_SECRET` in the environment used for `npm run deploy`. Set `TASK_SERVICE_URL` to your deployment’s HTTPS origin. Run:

   ```sh
   npm run deploy
   node scripts/setup-telegram.mjs
   ```

3. Ask your assistant to run `manage_telegram` with `{"action":"link"}`. Open the returned link privately, then press **Start** within ten minutes. Ask for `get_account_information` to confirm that Telegram is connected. Call `update_user_preferences` to configure `notifications`, for example `{"notifications":{"daily":"08:30","weekly":"09:00","overdue":null}}`. Weekly summaries arrive on the configured first day of the week.
4. Ask for a reminder a few minutes ahead and check `list_reminders` with `{"view":"deliveries"}` after the next Cron Trigger.

One Cron Trigger checks due records every five minutes. A newly deployed trigger can take up to 15 minutes to propagate. Reminder states include `pending`, `sent`, `failed`, `unconfigured`, `cancelled`, and `uncertain`. Explicit rate limit responses retry with backoff. An ambiguous transport failure is marked uncertain because Telegram does not expose an idempotency key for sending a message. The scheduler won’t intentionally send the same event again in that case. Telegram delivery uses the free Bot API and one message per linked chat per run. The Bot API receives only the notification text, which can include task titles. Without Telegram, MCP still stores reminders and provides their outcomes. ChatGPT Scheduled is a separate client feature governed by its plan and permissions; creating an MCP reminder does not create a ChatGPT scheduled task.

[Telegram Bot API](https://core.telegram.org/bots/api) · [Telegram free bot limits](https://core.telegram.org/bots/faq) · [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [ChatGPT Scheduled](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)

## Back up and restore

Use `export_tasks` with `format: "csv"` or `"json"` and follow each `nextOffset`. Use `export_account_data` for all task, project, dependency, recurrence, reminder, delivery, history, schedule, idempotency and account sections. The export omits bearer secrets and reusable OAuth credentials. `import_tasks` imports task fields with new IDs. Keep references only when they resolve in the receiving account. For an exact restore of IDs, history, and relations, back up D1:

```sh
npx wrangler d1 export DB --remote --config wrangler.deploy.json --output ./tasks.backup.sql
npx wrangler d1 time-travel info DB --config wrangler.deploy.json
```

Keep the backup privately and encrypted at rest. To rehearse restoring the SQL backup without touching the deployed database:

```sh
npx wrangler d1 execute DB --local --config wrangler.deploy.json --persist-to .wrangler/restore-rehearsal --file ./tasks.backup.sql
npx wrangler d1 execute DB --local --config wrangler.deploy.json --persist-to .wrangler/restore-rehearsal --command "SELECT count(*) FROM tasks"
```

To restore a downloaded SQL backup in Cloudflare, import into a **new, empty D1 database** and verify it before switching the Worker binding. For the default name:

```sh
npx wrangler d1 create actloom-restored --no-update-config
npx wrangler d1 execute actloom-restored --remote --config wrangler.deploy.json --file ./tasks.backup.sql
npx wrangler d1 execute actloom-restored --remote --config wrangler.deploy.json --command "SELECT count(*) FROM tasks"
```

To switch over, update the one D1 binding’s database name and UUID in `wrangler.deploy.json`, then run `npx wrangler deploy --config wrangler.deploy.json --no-autoconfig`. Keep the old database until you confirm the restored records. Subsequent runs of `npm run deploy` can target the restored database by setting `TASK_DATABASE_NAME=actloom-restored`. For an in-place point-in-time recovery within seven days, capture a new backup, then run `npx wrangler d1 time-travel restore DB --bookmark <BOOKMARK> --config wrangler.deploy.json`. This rolls back the entire database. OAuth KV is separate. Reconnect assistants and revoke historical credentials after a rollback if necessary. An account deletion removes live account data; older D1 restore points or offline backups can still contain that data.

[Cloudflare SQL import/export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) · [Cloudflare point-in-time recovery](https://developers.cloudflare.com/d1/reference/time-travel/)

## Free-tier budget

Verified against official service documentation on **December 25, 2026**. Expected infrastructure bill under normal personal usage on the listed plans is **$0/month**. The Cloudflare free signup requires no card, and this deployment uses no Cloudflare paid product or upgrade. Google sign-in uses only basic OAuth identity access with no billed API enabled. Telegram Bot API delivery and the optional standard GitHub Actions workflow fit their free allowances. These are ongoing free tiers rather than temporary infrastructure trials. AI subscriptions and account eligibility are separate; the backend calls no AI service.

| Service | Documented free allowance used here |
| --- | --- |
| Workers | 100,000 requests/day, 10 ms CPU per HTTP or Cron invocation, 50 general subrequests per invocation, five Cron Triggers per account, and HTTPS on workers.dev |
| D1 | 5 million rows read/day, 100,000 rows written/day, 500 MB per database, 5 GB total, up to 10 databases, seven-day Time Travel |
| OAuth KV | 100,000 key reads/day, 1,000 writes/day, 1,000 deletes/day, 1,000 lists/day, 1 GB stored |
| GitHub Actions | Standard public runners are free; GitHub Free private repositories include 2,000 standard minutes/month and 500 MB artifact storage |
| Telegram | Free standard bot messages, limited to roughly one per second per chat and approximately 30 per second across chats |

For example, 200 API/MCP calls, 20 task edits and 20 reminders per day, plus 288 scheduled ticks, give well under 1,000 Worker invocations/day. With 1,000 tasks and typical indexed filters, an illustrative budget is under 250,000 D1 rows read/day and a few thousand rows written/day, including indexes and history. Filter patterns, full-text scans and analytics ranges affect actual reads. Most ordinary authenticated requests use one token lookup and few KV writes. Workers returns platform errors such as 1027 or 1102 if hard request or CPU limits are reached. D1 or KV capacity errors that reach the application produce a retryable 503 when recognizable. Stop redundant requests and wait for the daily reset (midnight UTC for daily Cloudflare quotas). Cloud hosting usage is observable in the dashboard without a paid monitoring service.

[Workers Free signup](https://www.cloudflare.com/products/workers/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) · [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

## GitHub Actions and troubleshooting

Use `.github/workflows/ci.yml` for checks. The **Deploy Actloom to Workers Free** workflow is manual. Create an account-scoped Cloudflare API token with Workers Scripts Edit, D1 Edit, Workers KV Storage Edit, and account read access for Wrangler. In GitHub repository **Settings → Secrets and variables → Actions**, set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_SUBDOMAIN` and `GOOGLE_CLIENT_ID` as variables, and `CLOUDFLARE_API_TOKEN`, `GOOGLE_CLIENT_SECRET` and `OWNER_EMAIL` as secrets. Optional values are `TASK_WORKER_NAME`, `TASK_DATABASE_NAME`, `TELEGRAM_BOT_USERNAME` (variables), and `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (secrets). Set the Worker and database names explicitly in CI when [upgrading an existing deployment](SETUP.md#upgrade-an-existing-deployment). Use an account on Workers Free and standard runners. Leave GitHub billing disabled or set a zero spending limit for any metered usage. The Workflow needs no GitHub artifacts.

- **Wrangler says not logged in.** Run `npx wrangler login` from an interactive terminal and approve the Cloudflare browser request. Confirm with `npx wrangler whoami`. If an organization restricts OAuth apps, use the scoped API token described above.
- **Google reports redirect_uri_mismatch.** Register the exact URL ending in `/auth/google/callback` shown by the deployment script. Use a Web application client. Owner-only sign-in compares the verified Google email to the configured address.
- **The Google callback shows “Sign-in unavailable.”** On an unexpected callback failure, the page shows a **Diagnostic stage** such as `exchange_google_token`, `validate_google_identity`, `save_account`, or `complete_mcp_authorization`. An unsuccessful HTTP response from Google's token endpoint also shows a **Token exchange category** of `invalid_client`, `invalid_grant`, or `other_token_response`. Copy only those labels. Keep the address bar, callback URL, browser network exports, and raw Worker request logs private. The labels need no Workers Logs setting or log tail. Start a fresh sign-in from your assistant for each retry.
- **Assistant gets 401 or sees no tools.** A 401 on an unauthenticated MCP request is expected. Use the public HTTPS `/mcp` URL and OAuth. Confirm discovery with `npm run verify:remote -- <HTTPS_URL>` and check workspace permissions. If credentials expired or the client entry was deleted, remove the connector and reconnect via OAuth.
- **Reminder was scheduled but did not arrive.** Look up delivery state, verify `telegramConnected`, check the webhook configuration and the Cron Trigger dashboard, then allow one full five-minute tick after propagation. `uncertain` means an outcome could not be established. Read the recorded status before scheduling another notification.
- **Migration or deployment failed.** Fix the reported credentials or quota problem, keep the same Worker and database names, and rerun `npm run deploy`. The setup reuses existing resources and applies only pending migrations.
- **Cloudflare limits a request.** Shrink export pages or task batches for large notes, narrow search and analytics queries, and retry after the applicable quota resets. Use `npm run openapi` after modifying the API.

[Cloudflare token permissions](https://developers.cloudflare.com/workers/authorization/) · [GitHub Actions spending](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
