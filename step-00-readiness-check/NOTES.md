# Step 00: Readiness check

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.22.3 |
| npm | 11.19.1 |
| git | 2.54.0.windows.1 |
| Wrangler | 4.172.1 |

Accounts set up for this bootcamp only: GitHub (fork), Cloudflare (Wrangler logged in), Neon (project `learn-mcp`, Singapore). Secrets are kept outside the repo, never in git.

## Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes. Forked, cloned, committed, tagged `step-00-done` and pushed | - |
| 2. The terminal | Yes. All four versions print. Node was 24.14.1 and the Inspector needs 24.22.1+, so I upgraded with winget. An env var set in one terminal is gone in a new window because it only lives in that shell's process | - |
| 3. Reading TypeScript | Yes. `quantity: 2.5` fails `int()` so it returns the validation message before any request; `await` waits for the promise from `fetch`; a 404 returns `Stock service answered 404` | - |
| 4. HTTP, JSON and APIs | Yes. `curl.exe -i` gave `200 OK`, `content-type: application/json; charset=utf-8`, `default_branch` is `main`. A missing repo would give 404 | - |
| 5. SQL basics | Yes. One row, `Karachi Foods | 500`: `WHERE` drops the 50 order before grouping. `orders.customer_id` is a foreign key to `customers.id` | - |
| 6. Keeping secrets safe | Yes. `.gitignore` ignores `.dev.vars` and `.dev.vars.*` (except the example). Locally from `.dev.vars`, in production from `wrangler secret put`. A leaked key is rotated first, then cleaned up | - |
| 7. Working with Claude | Yes. Claude plans before acting, works in my local clone, and I review what goes to GitHub. The bootcamp skills (`build-mcp-server`, `build-mcp-app`, `build-mcpb`) are in `.claude/skills/`. A remote server over Streamable HTTP is the right model for Claude and ChatGPT | - |

## Reflection

- Learned: the stack runs on my own Cloudflare and Neon accounts, and the server has to be remote over HTTP to work in both Claude and ChatGPT.
- Hard: the MCP Inspector needs Node 24.22.1 or newer; I found my version was older and upgraded it before starting.
- Next on my own: read the MCP 2026-07-28 changelog to see what removing sessions means for a server.
