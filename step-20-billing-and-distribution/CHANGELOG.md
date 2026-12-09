# Changelog

The Stockroom sales server, from step 18 on. Versions follow semantic versioning (see `RELEASE.md`).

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
