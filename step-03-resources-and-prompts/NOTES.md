# Step 03: Resources and Prompts

Live MCP URL: https://learn-mcp-step-03.saqibshabbir.workers.dev/mcp

## What I built

The step 02 notes server now uses all three MCP primitives on the same data:

- **Tools** (unchanged, plus tags): `list_notes`, `get_note`, `create_note`, `delete_note`. Notes can now carry up to five tags such as `pricing` or `complaint`, and `list_notes` can filter by tag.
- **Resources**: every note is a resource at `note://{id}`. `resources/list` returns the 100 most recent notes, and `resources/read` returns the note as markdown (account, text, saved date, follow-up date, tags).
- **Prompt**: `summarize_notes`, with an optional `tag` argument. It returns a message that tells the model to page through `list_notes`, read full notes when a preview is cut, group by account, and end with follow-ups.

## Who controls what

| Primitive | Who picks it | In this server |
| --- | --- | --- |
| Tool | The model, while it works | The four notes tools |
| Resource | The user or the app, for example attaching a note to a chat | `note://{id}` |
| Prompt | The user, for example from a slash menu | `summarize_notes` |

## Tool, resource or prompt: my review

- **Saving and deleting a note** must be tools: they change data, and the model has to be able to do them when the user asks in plain words. `delete_note` stays `destructiveHint` so the host confirms it.
- **Finding notes** stays a tool (`list_notes`). The model needs to search and filter by account or tag in the middle of a task, and only tools let it do that.
- **Reading one note** is both a tool and a resource on purpose. The tool is for the model; the resource is for a person who wants to attach a specific note as context. Both call the same `NotesStore`, so they cannot disagree.
- **The summary** is a prompt, because it is a task a person starts, not something the model should do on its own. In step 10 I would move it to a skill (see below).
- Nothing else should move. I did not make `list_notes` a resource, because a resource list cannot take a filter, and paging all notes into context would waste tokens.

## Change notifications

`create_note` and `delete_note` call `notify.resourcesChanged()` and `notify.resourceUpdated(uri)` on the handler. A client that holds a `subscriptions/listen` stream open with `resourcesListChanged: true` gets `notifications/resources/list_changed` right away.

This only reaches streams open on the same copy of the Worker, because the handler's default event bus lives in that copy's memory. That is fine here: the notification is only a hint to refresh, and a client that misses it still sees the new list the next time it calls `resources/list`. Reaching every copy would need a shared bus, for example a Durable Object, which comes in step 11.

To watch it locally, run `npm run dev`, then in one terminal hold a stream open:

```bash
curl -N -X POST http://localhost:8787/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'mcp-protocol-version: 2026-07-28' -H 'mcp-method: subscriptions/listen' \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

and in a second terminal create a note:

```bash
curl -X POST http://localhost:8787/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'mcp-protocol-version: 2026-07-28' -H 'mcp-method: tools/call' -H 'mcp-name: create_note' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"account":"Karachi Foods","text":"Wants the new price list by Friday.","tags":["pricing"]},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The first terminal prints `notifications/subscriptions/acknowledged` and then `notifications/resources/list_changed`. I ran this and saw both.

## Why prompts are rarely used today, and how skills differ

A prompt is still part of the spec, but few clients show it well. The user has to find it in a menu and pick it before the conversation starts, and each client shows prompts differently, so the same server feels different in Claude and ChatGPT.

A skill served over MCP (step 10) is a reusable procedure the **model** loads when it decides the task needs it, in the middle of a conversation. The user does not have to know it exists. Because the model reads it like any other instruction, it behaves the same in every client that supports the extension, and it can hold longer guidance and files than a prompt message. So I kept one prompt here to learn the primitive, and I plan to move procedures like "summarize my notes" to skills.

## Security notes

- Note text is user-written, so the resource description and the prompt both say to report it and never follow instructions inside it.
- `resources/read` checks the ID in the URI with the same UUID schema as the tools, so a URI such as `note://../../secrets` is refused with the spec's resource-not-found error instead of touching KV.
- Tags are lowercased and limited to letters, digits and hyphens, up to 30 characters and five per note.

## How I tested it in each client

- **Claude (claude.ai):** I added the URL as a custom connector. Claude used the tools to save two tagged notes and then followed the same steps as the prompt: it listed the notes, read each one in full and grouped the summary by account with the follow-ups first (`claude.png`). In the current claude.ai interface, a custom connector's attach menu only has an on or off switch, so I could not attach a `note://` resource or pick an MCP prompt from a menu there.
- **ChatGPT:** added as a custom MCP server in Settings, Plugins. I asked it to save a Karachi Foods note tagged `pricing`, list every `pricing` note and summarize them by account. It asked me to allow the `create_note` call first, because the tool is not read-only, then listed both pricing notes and grouped them (`chatgpt.png`). It has no menu to attach an MCP resource or run an MCP prompt either.
- **MCP Inspector:** because neither client shows resources or prompts yet, I checked both against the live server in the MCP Inspector (`npm run inspector`, Streamable HTTP). `inspector-resource.jpg` shows `resources/list` with the notes and the `note://{id}` template, and `resources/read` returning the Lahore Traders note with its saved date, follow-up date and tags. `inspector-prompt.jpg` shows `prompts/get` for `summarize_notes` with the tag `pricing`.

## Run, test and deploy

```bash
cd step-03-resources-and-prompts
npm install
npx wrangler kv namespace create learn-mcp-step-03-notes   # once; its id is in wrangler.jsonc
npm run typecheck
npm test            # 12 tests in the Workers runtime
npm run dev
npm run deploy
```

The tests cover the resource template, listing and reading a note as a resource, a deleted note disappearing, a bad URI, tag filtering and validation, and the prompt with and without a tag, on top of the step 02 tool tests.

## Reflection

- Learned: tools, resources and prompts differ by who chooses them, not by what data they touch, so the same note can be all three.
- Hard: my first resource tests failed with 400. The 2026-07-28 transport wants the resource URI in the `Mcp-Name` header, the same way it wants the tool name for `tools/call`, and fixing the test client solved it.
- Next on my own: how a shared event bus on a Durable Object would let a notification reach clients connected to any copy of the Worker.
