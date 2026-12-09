# Step 01: Hello World

Live MCP URL: https://learn-mcp-step-01.saqibshabbir.workers.dev/mcp

## What this step does

A minimal remote MCP server on Cloudflare Workers with two read-only tools:

- `greet` takes a required `name` (1 to 100 characters) and returns a greeting.
- `get_time` takes an optional IANA `timezone` (defaults to UTC) and returns the current time there. An unknown zone returns a recoverable error that tells the model which names are valid.

Both tools return a short text summary and `structuredContent` that matches a Zod 4 output schema.

## How it is built

- `/mcp` is served by Cloudflare's stateless `createMcpHandler` from `agents/mcp/server`, with MCP SDK v2 (`@modelcontextprotocol/server@2.4.0`, the version `agents@0.35.1` lists as its peer dependency).
- The handler is created once at module level. For every request it calls `buildServer()`, which creates a new `McpServer` and registers the tools. Nothing about a request is kept in module scope.
- No sessions and no `initialize` handshake. The server follows the 2026-07-28 spec: each request carries its protocol version and client capabilities in `_meta`, and `server/discover` reports what the server supports. Older clients still work through the handler's legacy fallback.
- `compatibility_date` is 2026-12-09 (UTC) and there is no `nodejs_compat` flag.

## Run, test and deploy

```bash
cd step-01-hello-world
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest inside the Workers runtime
npm run dev         # local server at http://localhost:8787/mcp
npm run inspector   # MCP Inspector; connect it to http://localhost:8787/mcp (Streamable HTTP)
npm run deploy      # wrangler deploy
```

## Tests

`test/stateless.test.ts` runs in the Workers runtime through `@cloudflare/vitest-plugin`:

- `tools/list` returns exactly `greet` and `get_time`.
- 20 concurrent `greet` calls with different names each get their own name back and their own request ID.
- An unknown time zone and an empty name both return `isError: true` instead of throwing.

Two things I learned while writing the test:

- The handler checks the `Host` header to block DNS rebinding. A request without it gets 403, so the test sends `host: localhost` like a real client.
- Under the 2026-07-28 spec a `tools/call` must also send the `Mcp-Name` header with the tool name. Without it the server answers 400 because the header and body disagree.

## Why the server is built per request

If one `McpServer` were created at module level, every request handled by the same isolate would share it. A Worker isolate serves many requests at once, so request state on that shared object (the transport, in-flight calls, anything a tool stored on it) could be read or overwritten by another user's request. Building a fresh server in the factory gives each request its own object, and any copy of the Worker can answer any request.

## Connecting clients

- Claude: open Customize, then Connectors, then Add custom connector, and paste the URL above. The Free plan allows one custom connector, so remove the previous step's connector first.
- ChatGPT: open Settings, then Plugins, add a custom MCP server with the URL above, no authentication. Call a tool with `@`.
- Test prompt: "Use the learn-mcp-step-01 connector to greet Ayesha, then tell me the time in Asia/Karachi."
- Result: both clients called `greet` and then `get_time` with `Asia/Karachi` and showed the replies (`claude.png`, `chatgpt.png`).

## Reflection

- Learned: under the 2026-07-28 spec a remote MCP server keeps no session, so the server is rebuilt for every request and every request describes itself.
- Hard: my first test calls returned 403 and then 400. Reading the handler source showed the Host check and the required `Mcp-Name` header, and fixing the test made it match a real client.
- Next on my own: read how `server/discover` and extensions are negotiated, since MCP Apps and Skills build on that.
