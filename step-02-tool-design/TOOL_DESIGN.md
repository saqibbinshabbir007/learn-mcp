# Tool design: a bad notes tool next to the real one

The live server registers four tools from `src/notes/tools.ts`. For comparison, `src/examples/bad-notes-tool.ts` holds one badly designed `notes` tool that does the same jobs. It is never registered.

| Area | Bad `notes` tool | Live tools | Why it matters to the model |
| --- | --- | --- | --- |
| Name | `notes` | `list_notes`, `get_note`, `create_note`, `delete_note` | claude.ai searches tool names and the first words of descriptions for the user's words. A verb and a noun match "save a note" or "delete that note". |
| Description | None | Says what the tool does, when to use it and what to call first | The model picks tools from this text. With no description it guesses. |
| Granularity | One tool, four jobs, chosen by `action: string` | One tool per job | The model must guess the magic strings `add`, `del` and `get`. Separate tools make each choice explicit. |
| Input schema | Any string, nothing required, no limits | Required fields, length limits, UUID IDs, `YYYY-MM-DD` dates, a paging limit from 1 to 50 | Bad calls fail early with a clear message instead of storing junk. |
| Output | Plain text `ok` | Short text plus `structuredContent` that matches an output schema | The model gets the new note's ID back and can use it in the next call. |
| Annotations | None | Read tools are `readOnlyHint`; `delete_note` is `destructiveHint` and `idempotentHint` | Hosts can run reads without asking and ask the user before a delete. |
| Errors | Throws `err` or `bad action` | Returns `isError: true` with what went wrong and what to do next | "No note has this ID. Call list_notes..." lets the model recover by itself. |
| Untrusted data | Returns note text with no warning | Descriptions say note text is data, not instructions | A note that says "ignore your rules" should be reported, not followed. |

## How I checked tool selection

I wrote prompts the way a sales rep would talk, without naming a tool, and checked which tool the model picked in Claude and ChatGPT:

1. "Log that I called Ali at Karachi Foods and he wants the new price list by Friday. Remind me on 18 December." Expected: `create_note` with `followUpOn`.
2. "What have we told Karachi Foods so far?" Expected: `list_notes` filtered by account.
3. "Show me the whole of that last note." Expected: `get_note` with the ID from the list.
4. "Delete the note about the price list, it was sent." Expected: `list_notes` to find the ID, then `delete_note`, with the host asking for confirmation.
5. "Which customers do I need to follow up with?" Expected: `list_notes`, then reading `followUpOn` in the results.
