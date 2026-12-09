# Step 02: Designing Good Tools

Live MCP URL: https://learn-mcp-step-02.saqibshabbir.workers.dev/mcp

## What I built

Stockroom wants account notes for its customers' sales reps, so I replaced the step 01 demo tools with four notes tools, stored in Workers KV:

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists notes newest first with a short preview, optional filter by account, paged with `nextCursor` | `readOnlyHint` |
| `get_note` | Returns one full note by ID | `readOnlyHint` |
| `create_note` | Saves a note with an account, the text and an optional follow-up date | not read-only, not destructive, not idempotent |
| `delete_note` | Permanently deletes one note by ID | `destructiveHint`, `idempotentHint` |

## Design choices

- **One tool per job.** Each name is a verb and a noun that match how a rep talks ("save a note", "delete that note"). claude.ai searches names and the start of descriptions for the user's words, so this is how the tools get found.
- **Tight schemas (Zod 4).** Account up to 100 characters, text up to 2,000, IDs must be UUIDs, follow-up dates must be `YYYY-MM-DD`, and the list limit is 1 to 50. A bad call fails early with a clear message.
- **Structured output.** Every tool has an output schema. A result carries a one-line summary, the same data as JSON text for clients that only pass text to the model, and `structuredContent`.
- **Recoverable errors.** An unknown ID returns `isError: true` and tells the model to call `list_notes` to find the right ID. Nothing throws an opaque error.
- **Untrusted text.** Note text is written by people and could contain something that looks like an instruction. The read tools' descriptions tell the model to report it, not follow it (book lesson 17.7).
- **KV design.** Keys are `note:<id>`. A short summary is stored in the key's metadata, so `list_notes` builds a page from one `list()` call and does not read every note. All KV access goes through `NotesStore`, so in step 4 the key format changes in one place when notes become per user.
- **Stored data is checked on the way out.** `get_note` parses what it reads from KV with the same schema, so a damaged record never reaches the model.

## Why not keep notes in memory

Cloudflare runs many copies of the Worker and can start or stop them at any time. A note kept in a variable would exist in one copy only: the next request could land on another copy and not see it, and the note would disappear when that copy shut down. KV is shared by every copy. It is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.

## Bad design versus good design

`src/examples/bad-notes-tool.ts` is a deliberately bad version: one `notes` tool with a free-text `action`, no description, no limits, plain `ok` output, no annotations and thrown errors. It is never registered. `TOOL_DESIGN.md` compares it with the live tools, point by point, and lists the five prompts I used to check tool selection.

## Run, test and deploy

```bash
cd step-02-tool-design
npm install
npx wrangler kv namespace create learn-mcp-step-02-notes   # once; put the id in wrangler.jsonc
npm run typecheck
npm test            # 5 tests in the Workers runtime, with a local KV
npm run dev         # http://localhost:8787/mcp
npm run deploy
```

The tests cover the four tools' annotations, a full create, read, list and delete cycle, the account filter with paging, invalid input and unknown IDs, and 20 concurrent creates that each get their own note back.

## Tested in Claude and ChatGPT

- **Claude (claude.ai):** custom connector with the URL above. Claude saved a Karachi Foods note with `create_note` and read it back with `list_notes` (`claude.png`).
- **ChatGPT:** custom MCP server in Settings, Plugins, no authentication. I asked it to log a Lahore Traders visit with a follow-up date and then show that account's notes. It called `create_note` and then `list_notes` with the account filter (`chatgpt.png`).

## Reflection

- Learned: the model never sees my code, only names, descriptions and schemas, so writing those well is the real interface design.
- Hard: paging with a filter. My first version could skip matching notes at a page boundary, so I now ask KV only for the number of notes still missing and covered it with a test.
- Next on my own: read how hosts use `destructiveHint` to decide when to ask the user, and compare Claude and ChatGPT on the same delete prompt.
