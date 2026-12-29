# Set up Actloom

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/actloom-logo-dark.png">
  <img src="public/brand/actloom-logo.png" alt="Actloom" width="180">
</picture>

Deploy Actloom, connect it to your AI assistant, and verify that you can create and retrieve tasks from a conversation. Google handles sign-in, and Cloudflare D1 keeps your tasks available across chats.

If you already run this project, follow [Upgrade an existing deployment](#upgrade-an-existing-deployment) for the Actloom release.

## 1. Get the source

Install Git and Node.js 24 or later. Use Node.js 24.22.1 or later on the Node 24 line if you also plan to run MCP Inspector.

```sh
git clone https://github.com/HazimAdel101/personal-task-mcp.git actloom
cd actloom
npm ci
```

You also need a Cloudflare account with Workers Free and a Google account that you can authorize in Google Auth Platform. ChatGPT and Claude set their own plan and permission requirements. The server works with other clients that support remote MCP, Streamable HTTP, and OAuth.

## 2. Choose your Worker URL

In [Cloudflare Workers & Pages](https://dash.cloudflare.com/), select your Workers Free account and claim a `workers.dev` subdomain. A new Actloom deployment under `my-account` uses these addresses by default.

| Purpose | Example |
| --- | --- |
| Worker origin | `https://actloom.my-account.workers.dev` |
| Google authorized redirect URI | `https://actloom.my-account.workers.dev/auth/google/callback` |
| AI assistant connection URL | `https://actloom.my-account.workers.dev/mcp` |

Replace `my-account` with your subdomain throughout this guide. If you set `TASK_WORKER_NAME` before deployment, use that Worker name in each URL.

## 3. Create the Google sign-in client

1. In [Google Auth Platform](https://console.cloud.google.com/auth/overview), create or select a Google Cloud project.
2. Under **Branding**, set the app name to **Actloom**. Complete **Audience**. For a personal Gmail account, choose **External** if Google asks for a user type. If your project requires a test user, add the Google email you intend to use.
3. In **Clients**, create a client of type **Web application**. Add the exact Google redirect URI from step 2 under **Authorized redirect URIs**.
4. Keep the displayed **client ID** and **client secret** available for the local deployment prompts. Use the Google account you intend to allow as the owner email.

One Google OAuth client serves your Worker. MCP clients register separately with the Worker through OAuth discovery. Keep Google's client secret in the Worker's encrypted binding and out of your ChatGPT or Claude connector form. [Google OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect)

## 4. Deploy the Worker

```sh
npm run deploy
```

If needed, authorize Wrangler in your browser. When prompted, enter your subdomain prefix, Google owner email, Google client ID, and Google client secret. The secret input is hidden. If your Cloudflare login covers multiple accounts, set `CLOUDFLARE_ACCOUNT_ID` before running the command.

The setup script creates or reuses the D1 database and OAuth KV namespace, applies database migrations, uploads the Worker and its encrypted secrets, and configures the Cron Trigger. It prints the MCP URL after checking the public endpoint. It also writes `wrangler.deploy.json` for subsequent Wrangler commands. That file, local Wrangler state, and local environment files are ignored by Git.

If your terminal cannot open the browser for Wrangler, sign in first and then rerun setup.

```sh
npx wrangler login
npx wrangler whoami
npm run deploy
```

## 5. Connect an AI assistant

The Actloom consent screen shows which client is requesting access and where you will return after sign-in.

![Actloom consent screen with the requesting assistant, return domain, and Sign in with Google and Deny buttons.](docs/images/actloom-consent.png)

### ChatGPT

1. In ChatGPT on the web, select your eligible workspace and open **Plugins → Add → Add custom MCP server**.
2. Enter **Actloom** as the name and paste your Worker's `/mcp` URL.
3. Select **OAuth**. If ChatGPT asks how to register the client, choose **Dynamic Client Registration (DCR)**. No Google credential goes in this form.
4. Review the risk acknowledgment and select **Create as a plugin**. On the Actloom consent screen, check the requesting client and return address, then select **Sign in with Google**.
5. Open a new chat with Actloom selected and ask it to list your pending tasks.

ChatGPT documents custom MCP with full read and write support for Business and Enterprise/Edu workspaces. Your workspace permissions govern who can create and use a custom plugin. [OpenAI connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

### Claude

1. Open **Settings → Connectors → Add custom connector**.
2. Paste your Worker's `/mcp` URL. Choose OAuth with automatic registration if prompted.
3. On the Actloom consent screen, check the requesting client and return address, then sign in with the Google owner account. Enable Actloom in a conversation.

Claude's Free plan supports one custom remote connector. [Claude connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

## 6. Verify it works

Run a public smoke check with your own Worker origin.

```sh
npm run verify:remote -- https://actloom.my-account.workers.dev
```

This checks HTTPS, database health, OAuth discovery, and the authentication challenge. To verify the authenticated connection, ask your assistant to use Actloom to check system status or list pending tasks. To test a write, create a test task, retrieve it in another chat, and mark it complete.

Try these prompts after connecting:

- “Create a task called Review the deployment, due tomorrow.”
- “Show my incomplete tasks due this week.”
- “Mark Review the deployment complete.”

For a separate MCP test, run [MCP Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector) with your endpoint, connect using OAuth, and run the read-only `get_system_status` tool.

```sh
npx @modelcontextprotocol/inspector --server-url https://actloom.my-account.workers.dev/mcp --transport http
```

## Upgrade an existing deployment

Run `npm run deploy` from the updated checkout using your existing Cloudflare account, Worker origin, and Google OAuth client. The setup script rebuilds `wrangler.deploy.json` with the Actloom assets and reuses the Worker, D1 database, and OAuth KV namespace identified in the saved configuration. On a fresh checkout, it recognizes the previous default Worker (`personal-task-mcp`) from its existing OAuth namespace.

For CI, custom resource names, or a new checkout without the saved configuration, set `TASK_WORKER_NAME` and `TASK_DATABASE_NAME` explicitly to the names from the active deployment. Keep using its `/mcp` URL, Google callback URL, and credentials. If Telegram is enabled, pass the same three Telegram settings to the deploy command and keep the existing webhook. If you manage the deployment configuration by hand, carry over the `assets` setting from [wrangler.jsonc](wrangler.jsonc) and retain your active D1 and KV bindings. You can update the user-facing app name in Google Auth Platform, your assistant's connector settings, and Telegram without rotating credentials.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Google shows `redirect_uri_mismatch` | Confirm the client is a Web application client and its registered HTTPS redirect ends in `/auth/google/callback` on the exact deployed Worker hostname. |
| Actloom shows `exchange_google_token` and `invalid_client` | Confirm the active Worker uses a client ID and an active secret from the same Google Web OAuth client. If you rotate the secret, update the encrypted Worker binding and the environment or CI value you use for redeploys. |
| Actloom shows `invalid_grant` or an expired authorization | Start a new sign-in from the assistant or Inspector and complete it in the same browser tab flow. A callback from a prior attempt may already be consumed. |
| Sign-in works in Inspector but the plugin is unavailable in ChatGPT | Check that the ChatGPT web workspace supports custom MCP and that you have permission to add and use the plugin. |
| Wrangler reports that it isn’t logged in | Run `npx wrangler login`, approve the browser prompt, and check `npx wrangler whoami` before trying deployment again. |

If you need help, share only the short **Diagnostic stage** and **Token exchange category** shown on the page. Keep full callback URLs, browser exports, and credentials private.

## Optional operations

- [Run and test locally](README.md#local-development) without deploying.
- [Link Telegram](README.md#telegram-notifications) for optional reminder delivery.
- [Back up and restore your D1 database](README.md#back-up-and-restore).
- [Review free-tier limits](README.md#free-tier-budget) and [configure GitHub Actions](README.md#github-actions-and-troubleshooting).
