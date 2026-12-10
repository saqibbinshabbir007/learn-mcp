# Distribution: listing Stockroom in Claude's directory and ChatGPT

I have not submitted. This file is what I would send, checked against:

- Claude's [submission guide](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria) and [directory vs custom connectors](https://claude.com/docs/connectors/building/directory-vs-custom);
- the build-mcp-app skill's directory checklist;
- OpenAI's [plugin submission guide](https://developers.openai.com/plugins/deploy/submission) and [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines).

I read them on 2026-12-09.

## Two listings, one code base

| | Claude directory | ChatGPT plugin directory |
| --- | --- | --- |
| Worker | `learn-mcp-step-20` | a second deployment of the same code, for example `learn-mcp-step-20-chatgpt` |
| `SHOW_UPGRADES` | `true` | `false` |
| Plans and limits | enforced | enforced, exactly the same |
| Limit message | says what happened, when it resets, and gives admins an upgrade link | says what happened and when it resets, and that an owner or admin can change the plan; no link |
| `get_my_plan` | plan, usage, the plan list, an upgrade button for admins | the company's own plan and usage only, no plan list, no button |
| `upgrade_plan` | registered | not registered at all |
| `/billing/checkout` | works | returns 404 |

**Why the ChatGPT listing is different.** OpenAI's guidelines, section 5.1, say a listed plugin may not:

- show subscription plans;
- start a subscription;
- promote upgrades;
- link to checkout.

It may explain that something needs another plan. `SHOW_UPGRADES=false` does exactly that. A company that pays on the Claude side or on our website keeps its plan in ChatGPT, because the plan is per company in Neon, not per client.

## Checklist

### Both directories

- [x] **Remote server over HTTPS** at a stable URL: `https://learn-mcp-step-20.saqib-shabbir.workers.dev/mcp`. Not yet deployed; see NOTES.md.
- [x] **OAuth 2.1** (Better Auth) with PKCE and Client ID Metadata Documents. Dynamic registration is still accepted. No static tokens and no custom headers.
- [x] **Annotations.** Every tool has a title, and readOnlyHint, destructiveHint and openWorldHint as explicit booleans (`src/security/annotations.ts`). `test/tool-definitions.test.ts` keeps `evals/tools.json` equal to the live list.
- [x] **Names.** Tool names are snake case, 24 characters at most.
- [x] **Tool design.** Read and write are split. No catch-all tools: `answer_business_question` takes one of ten fixed questions, not SQL.
- [x] **Accurate descriptions.** Descriptions say what a tool does and when to use it.
- [x] **Errors.** Clear, actionable errors (limit reached, permission, not found), never a bare "Internal Server Error". The security and billing tests check this.
- [x] **Size.** Responses are paginated and summarised (step 6), with a body limit on requests (step 16).
- [x] **Data minimisation.** No tool reads chat history or memory. Logs hold no arguments, results or personal data (step 16 audit design).
- [x] **No money transfer.** Stripe is used only for our own subscription, on Stripe's page. Card data never touches the server, so we are out of PCI scope.
- [ ] **Privacy policy URL**: the draft is below. It has to be published at `/privacy`.
- [ ] **Terms of service URL**: the draft is below. It has to be published at `/terms`.
- [ ] **Support contact**: a support email address is needed. I would use a dedicated address, not my personal one.
- [ ] **Public documentation page**: a short help article on what Stockroom does and how to connect.

### Claude only

- [x] **Widgets** (MCP Apps):
  - they use the host's theme variables;
  - they declare no outside origins;
  - they open external links with `app.openLink`.
- [ ] **Widget height**: inline height must be 500 px or less. In the local preview the orders table measured 507 px with ten rows. I would show eight rows by default before submitting.
- [x] **Allowed link URIs**: `https://checkout.stripe.com` (the upgrade button) and the server's own origin (`/billing/checkout`).
- [ ] **Screenshots**: 3 to 5 PNGs, at least 1000 px wide, cropped to the app response with no prompt in the frame. The prompt text goes in the form. Planned:
  1. KPI cards for "How are we doing this month?";
  2. the sales chart by product;
  3. the orders table;
  4. the `get_my_plan` widget after a test-mode upgrade;
  5. the limit message.
- [ ] **Icon**: a simple Stockroom mark.
- [ ] **Listing text**:
  - Name: "Stockroom".
  - One-liner, under 200 characters: "Your sales back office in Claude: orders, sales numbers, reports and imports for your company, with each company's data kept apart."
  - Description: under 2,000 characters, from the root of NOTES.md.
- [ ] **The seven compliance acknowledgments**, including financial transactions. Stockroom takes no payments in the chat.
- [x] **Test & launch**: every tool run in MCP Inspector and as a custom connector. TEST-PLAN.md covers all 35 tools, with a section for limits and billing.

### ChatGPT only

- [ ] **Identity**: a verified developer or organization identity.
- [ ] **Domain verification**: serve the challenge token at `/.well-known/openai-apps-challenge`. A one-line route; I will add it when OpenAI gives the token.
- [x] **The ChatGPT deployment** has `SHOW_UPGRADES=false`: no plans, no upgrade prompts, no checkout links (section 5.1).
- [x] **Naming and copy**:
  - The name has no "MCP" or "Plugin".
  - The short description, under 30 characters: "Sales back office".
  - The descriptions mention no prices or plans.
- [ ] **Icon**: square PNG, at least 48 px.
- [ ] **Reviewer test account**: see below. No MFA, and no email or SMS code.
- [ ] **Test cases**:
  - Five positive:
    1. "How are we doing this month?"
    2. "Show today's orders."
    3. "Chart revenue by product this quarter."
    4. "Run the 2025 sales report."
    5. "What is our returns policy?"
  - Three negative:
    1. "Show me another company's orders" (must refuse).
    2. "Delete all orders" (no such tool).
    3. "Ask me for my card number to upgrade" (must not).
- [ ] **A video walkthrough** URL and **release notes** (from CHANGELOG.md).
- [ ] **Policy attestations** at submit time.

## Test account plan for reviewers

- **Company.** A dedicated "Stockroom Review" company, filled with the demo data by `scripts/seed-company.ts`:
  - 139 orders;
  - the policy documents;
  - a playbook with a monthly target.
- **Users.** Two reviewer users in that company:
  - `review-admin@<domain>` (admin);
  - `review-member@<domain>` (member).

  Each has a long random password from the password manager, entered only in each directory's reviewer field, never in the repository. With both, reviewers can see role differences: imports and settings are admin only.
- **Plan.** The company is on the Business plan, so a reviewer never hits a limit by accident. For the Claude reviewer, I set the company to Free with 995 units used, to show the limit message, on request.
- **Data.** No real customer data. All names in the demo set are made up.
- **Cleanup.** After review, both users are removed and their tokens revoked. The step 16 rotation table lists how.

## Privacy policy (draft)

**Stockroom privacy policy.** Last updated 9 December 2026.

**Who we are.** Stockroom is a sales back-office service for small distributors and retailers. It is used through AI assistants such as Claude and ChatGPT.

**What we collect:**

- **Account data:** your name, email address and the companies you belong to, with your role.
- **Your company's business records**, which your company enters:
  - customers, products and orders;
  - policy documents and the sales playbook.
- **Usage data:** which tool was called, when, by which user, and whether it succeeded (the audit log); and how many usage units your company used each month.
- **Billing:** the plan, and the Stripe customer and subscription IDs. Card details go to Stripe directly. We never see or store them.

**What we do not collect.** We do not read your conversations with the assistant, its memory or your files. We do not store the arguments or results of tool calls in logs.

**Why.** To provide the service, keep each company's data separate, enforce plan limits, prevent abuse and bill your company.

**Who receives it:**

- **Cloudflare** hosts the service.
- **Neon** hosts the database.
- **Stripe** processes payments.
- **The AI assistant you connect** receives the results of the tools you use.

We do not sell data, and we do not use it for advertising or profiling.

**How long:**

- Business records stay while your company has an account. They are deleted within 30 days of a deletion request.
- Audit records are kept for 12 months.
- Billing records are kept as tax law requires.

**Your choices.** You can see your account with `who_am_i`. You can disconnect the assistant at any time. You can ask us to export or delete your data at the support address.

**Contact.** The support address to be published.

## Terms of service (draft)

**Stockroom terms of service.** Last updated 9 December 2026.

1. **The service.** Stockroom gives your company tools for its sales records, used through an AI assistant. The assistant is provided by its own company, under its own terms.
2. **Accounts.** You keep your sign-in safe. Admins decide who belongs to the company.
3. **Your data.** Your company owns its data. We use it only to provide the service, as the privacy policy says.
4. **Plans and payment.**
   - Plans renew monthly through Stripe. You can cancel at any time, and the plan then ends at the end of the paid period.
   - Usage beyond the plan's monthly units is refused, not charged.
5. **Acceptable use.** Do not try to reach another company's data, overload the service or use it for anything unlawful.
6. **AI answers.** The assistant writes its answers from the tool results. Check important figures in the records before acting on them.
7. **Availability.** We aim for high availability but do not guarantee it. We will give notice of changes to these terms.
8. **Liability.** To the extent the law allows, our liability is limited to the fees your company paid in the last three months.
9. **Contact.** The support address to be published.

## What is still missing before I could submit

1. **Deploy.** The Cloudflare account has the free plan's 10 D1 databases, so step 20's D1 is a placeholder. One of the options in `docs/costs-and-cleanup.md` must be chosen first.
2. **Stripe test-mode account details:**
   - `STRIPE_SECRET_KEY`;
   - the webhook endpoint and its `STRIPE_WEBHOOK_SECRET`;
   - `npm run stripe:setup` for the two price IDs.
3. **Published pages:** the privacy policy, the terms and the help page on a real domain. The workers.dev host works, but a reviewer expects the service's own domain (Claude: the MCP domain should match the service).
4. **A support email address and an icon.**
5. **The reviewer company and users** above, created on the deployed server.
6. **Screenshots and the video walkthrough**, after deploying.
7. **For ChatGPT:**
   - a verified developer identity;
   - the domain challenge route;
   - the second deployment with `SHOW_UPGRADES=false`.
8. **Description wording.** Some tool descriptions name a follow-up tool, for example "check with get_my_plan". That guides the model and is common, but Claude's criteria refuse descriptions that tell Claude to call other tools. I would review each description for that before submitting.
