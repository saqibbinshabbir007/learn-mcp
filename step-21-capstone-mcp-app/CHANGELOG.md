# Changelog

The Stockroom sales server, from step 18 on. Versions follow semantic versioning (see `RELEASE.md`).

## 1.1.0 (step 20)

- **Added:**
  - three plans (Free, Team, Business) with monthly usage units, counted per company in a Durable Object and checked on every tool call;
  - `get_my_plan` with its widget, and `upgrade_plan`, which opens Stripe Checkout (test mode) outside the chat;
  - the Stripe webhook, which is the only thing that changes a plan;
  - a confirmation before a call that uses a fifth or more of the plan;
  - the `SHOW_UPGRADES` setting for the ChatGPT listing.
- **Changed:**
  - reports and imports stop if the company's plan ends while they are queued;
  - every tool lists its title and all three hints.
- **Users must:** nothing. Existing companies start on the free plan; their admins can upgrade.

## 1.0.1 (step 19)

- **Added:**
  - `get_sales_kpis` and the KPI cards widget;
  - the widget library.

## 1.0.0 (step 18)

First production release.

- **Added:**
  - staging and production environments, each with its own resources;
  - the CI/CD pipeline, with a staging smoke check, an eval gate and an approved production deploy;
  - `npm run check:environments`;
  - the cross-client test plan and this release process.
- **Carried over from steps 1 to 17:**
  - 32 tools, 4 widgets and the skills;
  - Durable Objects, queues, the report Workflow, and Tasks and Events;
  - scopes, confirmations, the audit log, structured logs and traces.
- **Users must:** connect again to the production URL. Tokens from earlier steps name a different audience.
