# Actloom | Investor brief

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/actloom-logo-dark.png">
  <img src="public/brand/actloom-logo.png" alt="Actloom" width="180">
</picture>

**Turn conversations into action.**

Actloom is an AI-connected productivity platform that turns conversations with AI assistants into persistent tasks, structured plans, and automated reminders. It is available as a self-hosted service for eligible ChatGPT and Claude environments and other compatible Model Context Protocol (MCP) clients. The assistant provides the chat interface. Actloom stores the records, applies changes, and runs scheduled work.

## Decision summary

```yaml
product: Actloom
tagline: Turn conversations into action.
repository_version: "1.0.0"
evidence_scope: repository_review
product_category: ai_connected_productivity
delivery_model: self_hosted_backend
default_access: single_google_account
optional_access: separate_accounts_with_opt_in_signups
commercial_stage: unknown
verified_live_deployments: null
active_users: null
retention: null
revenue: null
pricing: null
observed_operating_cost: null
suggested_next_step: validate_with_a_focused_user_pilot
investment_case: insufficient_commercial_evidence
```

`null` means the repository supplies no figure or verification. It carries no numerical value. The investment assessment reflects the scope of the available evidence.

## What the product does

The intended user already plans work in an AI assistant and wants to turn those conversations into tasks they can retrieve and act on later. For example, a consultant can ask the assistant to save “Send the revised proposal on Thursday at 10,” check the week’s workload in a new chat, and mark the proposal sent. If Telegram is linked, Actloom can also send a reminder outside the conversation.

| Capability | What the user can do | Repository evidence |
| --- | --- | --- |
| Task and project management | Create, search, reschedule, and complete tasks. Organize work with projects, priorities, checklists, subtasks, and dependencies. | [Tool definitions](src/operations.ts), [task schema](src/schema.ts) |
| Planning and reporting | Ask the assistant for a plan using due dates, estimated effort, and working hours. Review project progress, overdue work, and completion trends. | [Planning and analytics](src/planning.ts), [project progress](src/organization.ts) |
| Recurrence and reminders | Set tasks to repeat on a calendar or after completion. Schedule reminders and check delivery outcomes. Telegram delivery requires a linked account and runs on a five-minute scheduler. | [Recurrence](src/recurring.ts), [notifications](src/notifications.ts), [scheduler configuration](wrangler.jsonc) |
| Data portability and write controls | Import or export tasks as CSV or JSON, export account data by section, and undo eligible task changes. Supported writes can use retry keys and revision checks. | [Data operations](src/data.ts), [tool definitions](src/operations.ts) |

The backend runs on Cloudflare Workers. D1 stores task and account data, KV stores OAuth client and grant state, and Google handles sign-in. MCP lets a compatible assistant discover and call typed tools. A versioned REST API supports other integrations. Planning advice and conversation quality depend on the connected assistant. The backend makes no AI model calls, so model inference is outside its direct cost base. [Architecture and hosting notes](README.md), [worker entry point](src/index.ts), [MCP interface](src/mcp.ts), [REST API specification](openapi.json)

## Where the business case could come from

- **Initial user hypothesis.** Start with solo operators who already use a compatible assistant several times a week and manage deadline-driven work with recurring follow-ups. Their current task system is the baseline for measuring whether conversation-based capture and follow-through save time or reduce missed tasks.
- **Distribution and pricing hypothesis.** Self-hosting gives the operator control of the deployment, with setup for Cloudflare, Google sign-in, and the assistant connector. A paid managed deployment is one option to test if users value the workflow and want easier setup. Custom connector eligibility and permissions can still affect adoption.
- **Costs to validate.** Measure hosting usage, setup support, and reminder delivery at pilot volume. The repository documents a free-tier path for personal use. Commercial usage and support costs require separate measurement. [Setup guide](SETUP.md), [hosting assumptions](README.md#free-tier-budget)

## Risks that affect the decision

| Risk | Why it matters | Evidence to request |
| --- | --- | --- |
| Connector access and onboarding | Users need a compatible client and permission to connect. Self-hosting adds deployment and sign-in steps. | Connection success and time to first completed task by client. Record setup drop-off and support time. |
| Accuracy of assistant-driven actions | Wrong dates or task matches can undermine trust. The service has typed inputs, safeguards for ambiguous titles, and undo for eligible writes. | Live create, retrieve, reschedule, and complete flows. Track incorrect actions, corrections, and undo use. |
| Reminder reliability and operating cost | Delivery depends on scheduled processing and Telegram. A scheduled reminder and an externally delivered message are separate events. | Live delivery success and delay, scheduler health, Cloudflare usage, and support cost per active account. |
| Product and distribution rights | The repository shows personal account workflows. A team or managed-service investment thesis requires its own product and rights diligence. | Confirm ownership and licensing. Verify demand for managed hosting and, if the thesis needs collaboration, validate shared workflows and access controls. |

## Evidence and decision rules

Local validation for the Actloom release passed type checking, all 18 integration tests, the OpenAPI consistency check, and a Cloudflare deployment dry run. The tests cover authentication, account isolation, task changes, recurrence, and reminders, with simulated Google and Telegram responses. The repository includes deployment automation and a remote smoke-check script. Production client compatibility, live reminder delivery, and customer adoption require separate evidence. [Integration tests](test/integration.test.ts), [CI workflow](.github/workflows/ci.yml), [remote verification script](scripts/verify-remote.mjs)

For each decision, record the evidence source, date, sample size, and observed result. Use `passed`, `failed`, or `unknown` for each gate. If a required gate is `unknown`, collect the evidence before advancing. Agree on pilot success thresholds before collecting results.

| Order | Decision gate | Evidence that can support a pass | Action if it fails |
| --- | --- | --- | --- |
| 1 | Confirm the live workflow | Intended users can connect a target assistant, create and retrieve a task in separate conversations, complete it, and verify delivery if reminders are part of the pilot. | Fix onboarding or reliability, then repeat the live check. |
| 2 | Establish recurring value | Pilot users meet the agreed activation and week-four retention thresholds, and the workflow improves a measured outcome such as task capture time or missed follow-ups against their baseline. | Revisit the target user or use case before expanding the pilot. |
| 3 | Establish commercial viability | Obtain paid commitments or actual payments, measure hosting and support costs per active account, and confirm distribution rights. | Hold the investment decision while testing pricing, costs, or rights. |

Measure **activation** as the share of pilot signups who complete a first task workflow through an assistant. Measure **week-four retention** as the share of activated users who perform a task action in week four. Track **paid conversion** among users shown an actual paid offer. Segment by assistant to identify where client access affects results.
