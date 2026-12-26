# enterprised-sdk

Use Enterprised as the backend for any app: your own tables, server functions, live queries and a generated dashboard,
hosted on Enterprised's Cloudflare compute.

There are two ways in.

## 1. You use agents, you don't write code

Connect your agent to Enterprised's MCP server (token at https://app.enterprised.app/agent), then ask it for a backend:

> "Make me a backend to track leads: name, phone, budget and status. Add the three enquiries from this email."

The agent uses `create_project`, `define_table` and `add_document`. Open the dashboard from
https://app.enterprised.app/projects to see and edit the data, or add tables from the dashboard's **New table** page.
Tables are private to you until you say otherwise: tick a table under **Sign-in and access** in the dashboard (or ask
your agent) and apps can read it at `https://app.enterprised.app/p/<project>/api/query` with the built-in `_list` and
`_get` queries.

## 2. You (or your agent) write code

```sh
npx enterprised init                # adds enterprised/: schema.ts, functions.ts, worker.ts
npx enterprised dev                 # runs locally; dashboard at http://localhost:8787/admin
export ENTERPRISED_TOKEN=ent_...    # from https://app.enterprised.app/agent
npx enterprised create my-app       # a hosted project
npx enterprised deploy my-app       # your functions on Enterprised; the data stays
```

```ts
// enterprised/functions.ts
const { query, mutation } = defineFunctions(schema);
export const listTasks = query({ handler: (ctx) => ctx.db.query("tasks").order("desc").collect() });
export const addTask = mutation({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.db.insert("tasks", { text, done: false }) });
```

```ts
// in your app
import type * as api from "./enterprised/functions";
const db = new EnterprisedClient<typeof api>("https://app.enterprised.app/p/my-app");
const tasks = useQuery(db, "listTasks", {});   // live: re-renders when tasks change
await db.mutation("addTask", { text: "Ship it" });
```

## For coding agents (Claude Code, Codex)

`npx enterprised init` also writes `AGENTS.md` and `CLAUDE.md` (never over existing files; `--force` to replace). The loop: `npx enterprised dev --json` (one line with the local URL when ready), `npx enterprised test-call <function> '<json args>'` to try a function locally, `npx enterprised doctor` to check the project and your token, then `npx enterprised deploy <name>` (refused while `schema.ts` or `functions.ts` have type errors; `--force` skips that).

`--json` on `init`, `create`, `deploy` and `doctor` prints one JSON object on stdout; errors are `{"ok":false,"error","code","reason","fix"}`. Exit codes: 0 done, 1 failed, 2 usage, 3 conflict, 4 not signed in. The CLI never prompts. The token comes from `ENTERPRISED_TOKEN`, or the `account` entry (written by `enterprised login`) in `~/.config/enterprised/config.json` once `enterprised login` exists.

## Signing in from a coding agent

`enterprised login` waits up to 15 minutes for you to approve in the browser, and an agent only sees a command's output when it ends. So agents use two steps:

```sh
enterprised login --start   # prints the link and code, then returns at once: show them to the user
enterprised login --wait    # waits for the approval, then signs in
```

`--json` works on both. The `AGENTS.md` that `enterprised init` writes, and the "not signed in" error, say this too.

## Deploy a static site (Astro and others)

```sh
npm run build                    # Astro writes to dist/
npx enterprised deploy           # finds dist/, signs you in the first time, publishes
```

No backend folder and no project to create first: the site is named after your `package.json` (`--name` to choose), and the same command again replaces its files. `--site <folder>` publishes another folder; `--json` prints one JSON line. Pages, a `404.html` and clean URLs work as Astro builds them. Only the built static files are published, so on-demand rendering (an adapter or `output: "server"`) is not supported yet.

## Chat with Enterprised AI

```sh
npx enterprised login            # once, in the browser
npx enterprised                  # opens the chat (or: npx enterprised chat --store <slug>)
```

Ask questions about a store, then type `/build` to let it change the store's files. Each change is shown as a diff, and goes live when you publish. It runs on Enterprised's own models, so you need no Claude or Codex account; usage counts against your plan's AI chat allowance, and the Free plan has none.

For agents and scripts, ask once and read the events: `npx enterprised chat "what colour is the header?" --store my-store --json` prints one JSON line per event (`text`, `tool_input`, `changed` with `before` and `after`, `error`, `done`). `--build` lets it edit. Exit codes are the same as the rest of the CLI.

## Signed-in users

**Built-in sign-in** (projects hosted on Enterprised, no provider needed): the project emails a one-time code.

```ts
await db.auth.requestCode("ana@example.com");
const user = await db.auth.verifyCode("ana@example.com", "123456");   // { id, email }; the session is kept and sent for you
await db.auth.user();      // the signed-in user, or null
await db.auth.signOut();
```

The session token lives in `localStorage` in a browser and in memory elsewhere; pass `new EnterprisedClient(url, { storage: { get, set } })` to keep it somewhere else. In functions, `ctx.auth.getUserIdentity()` returns the user with the same shape as below (`tokenIdentifier`, `subject`, `email`). Projects deployed before this need one more `npx enterprised deploy` to get it. Owners see and disable users under Projects, Users.

Or bring your own: your app signs people in with any OpenID Connect provider (Clerk, Auth0, Google, Firebase, Supabase...) and hands
the client a way to get the user's ID token. Functions then know who is calling:

```ts
// in your app
db.setAuth(() => clerk.session?.getToken({ template: "enterprised" }));

// enterprised/functions.ts
export const myNotes = query({
	handler: async (ctx) => {
		const me = await ctx.auth.getUserIdentity();   // null when signed out
		if (!me) throw new FunctionError("Sign in first");
		return (await ctx.db.query("notes").collect()).filter((n) => n.owner === me.tokenIdentifier);
	},
});
```

Tell the project which providers to trust, in code or in the dashboard's **Sign-in and access** page:

```ts
createProject({ schema, functions, auth: { providers: [{ issuer: "https://your-app.clerk.accounts.dev", audience: "enterprised" }] } });
```

Tokens are checked against the provider's published keys (RS256 or ES256), and must have the right issuer, audience
and expiry. A request with a bad token is refused (401); one with no token runs as a signed-out caller.

## Indexes and pagination

Without an index a query reads its whole table. Declare an index and read through it to read only what matches, already sorted:

```ts
// schema.ts
posts: defineTable({ author: v.string(), score: v.number() }).index("by_author_score", ["author", "score"]),

// functions.ts
export const top = query({
	args: { author: v.string(), cursor: v.optional(v.union(v.string(), v.null())) },
	handler: (ctx, { author, cursor }) =>
		ctx.db.query("posts")
			.withIndex("by_author_score", (q) => q.eq("author", author).gte("score", 10))
			.order("desc")
			.paginate({ numItems: 20, cursor }),
});
```

`withIndex` takes `eq` on the index's fields in order, then at most one lower bound (`gt`, `gte`) and one upper bound (`lt`, `lte`) on the next field. `paginate` returns `{ page, isDone, continueCursor }`; pass `continueCursor` back to get the next page. Documents with a missing field sort first. Changing an index's fields rebuilds it; removing it drops it.

## Full-text search

Add a search index over one text field, with optional fields to filter on exactly. Results come best match first, update live like any query, and include documents the current mutation just wrote. Any word may match; the last one also matches as a prefix, so results appear while someone types.

```ts
messages: defineTable({ body: v.string(), channel: v.string() })
	.searchIndex("search_body", { searchField: "body", filterFields: ["channel"] }),

ctx.db.query("messages")
	.withSearchIndex("search_body", (q) => q.search("body", "hello hi").eq("channel", "#general"))
	.take(10);
```

It runs on SQLite's FTS5 inside the project's Durable Object, written in the same transaction as the documents. `.filter`, `.take`, `.collect` (up to 1024 results) and `.paginate` all work.

## Vector search

Store embeddings in a field and add a vector index. Search it from an action, usually right after creating an embedding for the user's text:

```ts
foods: defineTable({ description: v.string(), cuisine: v.string(), embedding: v.array(v.number()) })
	.vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 1536, filterFields: ["cuisine"] }),

export const similarFoods = action({
	args: { text: v.string() },
	handler: async (ctx, { text }) => {
		const vector = await embed(text, ctx.env.OPENAI_API_KEY);      // any embeddings API
		const hits = await ctx.vectorSearch("foods", "by_embedding", {
			vector, limit: 16, filter: (q) => q.or(q.eq("cuisine", "French"), q.eq("cuisine", "Indian")),
		});
		return hits;                                                   // [{ _id, _score }], best first; _score is cosine, -1 to 1
	},
});
```

Vectors are checked on write (wrong length is refused) and searchable as soon as the mutation commits. Each search scores every vector that passes the filter: fast up to tens of thousands per table.

## Actions, internal functions and HTTP routes

An **action** can call outside services with `fetch`. It isn't a transaction: it reads and writes through `ctx.runQuery`, `ctx.runMutation` and `ctx.runAction`, each its own transaction, as the same caller. Clients run actions with `db.action(name, args)` (React: `useAction`).

`internalQuery`, `internalMutation` and `internalAction` can't be called from outside: only by other functions, the scheduler, crons, HTTP routes and the owner (dashboard, MCP). The client's types leave them out.

**HTTP routes** are your own endpoints, served from the project's address (webhooks, downloads):

```ts
// functions.ts
export const razorpayWebhook = httpAction(async (ctx, req) => {
	const event = await req.json();
	await ctx.runMutation("markPaid", { orderId: event.payload.order.entity.id });
	return new Response("ok");
});

// worker.ts
const http = httpRouter();
http.route({ path: "/razorpay/webhook", method: "POST", handler: functions.razorpayWebhook });
const { Project, worker } = createProject({ schema, functions, http });
```

`/api/` and `/admin` are the project's own. `ctx.auth` works with an `Authorization: Bearer` sign-in token.

## Scheduled functions and crons

```ts
await ctx.scheduler.runAfter(5 * 60_000, "sendReminder", { userId });     // in a mutation or action
await ctx.scheduler.runAt(new Date("2027-01-01T00:00:00Z"), "happyNewYear");
await ctx.scheduler.cancel(jobId);

// crons.ts
const crons = cronJobs();
crons.interval("clear old sessions", { hours: 1 }, "clearSessions");
crons.daily("daily report", { hourUTC: 3, minuteUTC: 30 }, "sendReport");
crons.cron("weekday mornings", "0 9 * * 1-5", "remind");
export default crons;                       // createProject({ ..., crons })
```

Jobs are stored in the project's SQLite and woken by a Durable Object alarm. Scheduling from a mutation happens only if the mutation commits. A scheduled mutation runs **exactly once** (it is marked done in the same transaction as its writes); a scheduled action runs at most once. Every run, with its result or error, shows on the dashboard's Scheduled jobs page for 7 days.

## Files

Bind an R2 bucket as `FILES` (hosted projects have one). Then:

```ts
// a mutation returns an upload address (good for an hour); the browser POSTs the file to it
export const uploadUrl = mutation({ handler: (ctx) => ctx.storage.generateUploadUrl() });
const storageId = await db.upload(await db.mutation("uploadUrl"), file);   // save storageId in a document: v.id("_storage")

await ctx.storage.getUrl(storageId);        // the file's address, or null
await ctx.storage.getMetadata(storageId);   // { size, contentType, _creationTime }
await ctx.storage.delete(storageId);        // in a mutation: after it commits
await ctx.storage.store(blob);              // actions: store bytes you fetched or made
await ctx.storage.get(storageId);           // actions: read them back as a Blob
```

Files are served straight from R2. Their addresses are long and random, so anyone with the address can download the file.

## Environment variables

Functions read `ctx.env`: the worker's vars and secrets, plus values set on the dashboard's Environment variables page (those win). `ADMIN_KEY` is never passed to functions.

Connected services: in an action, `ctx.integrations.fetch("stripe", "/v1/customers", { method: "POST", body })` calls the service with the key you connected on the project's dashboard (Integrations) or through your agent. The key is added on Enterprised's side and the call can only reach that service's own API host, so your code never holds the key. Supported today: claude, codex, gemini, sarvam and stripe. Only on a deployed project; locally it throws.

## Dashboard

Data (with editing), Run a function, Scheduled jobs (with cancel), Logs (every mutation, action, HTTP call and error is kept; successful queries since the project last started), Files, Environment variables, and Sign-in and access. WebSockets hibernate: an idle project with open connections stops costing compute, and live queries come back when it wakes.

## Many viewers: relays

A project is one Durable Object, so every write is in order. Reads can spread out: turn on relays and each Cloudflare
location gets a Relay that holds its visitors' live connections and answers their one-off queries.

```ts
const { Project, Relay, worker } = createProject({ schema, functions, relays: true }); // or the RELAYS=on var
export { Project, Relay };
```

(`wrangler.jsonc` binds `Relay` as `RELAY`; `enterprised init` writes it for you.) Viewers of the same query as the same
user share one subscription per location, so a thousand people on one page cost the project one subscription per
location instead of a thousand. Mutations still run on the project. A client that just wrote never reads from before its
write: each write returns its commit number, the client sends it with its next query, and the relay waits until it has
caught up or hands the query to the project. Relays cost compute while someone is connected through them, so they're off
by default.

## What it guarantees

- A mutation is all or nothing, and mutations run one at a time.
- Every write is checked against the table's fields; every function's arguments against its own.
- Live queries update when a table they read changes, and only then.
- Types flow from your functions file to the client: a wrong name or field fails to compile.
- Changing a table's fields is refused if documents already in it would no longer fit.
- Search and vector indexes are written in the same transaction as the documents: never behind.
- A scheduled mutation runs exactly once; a scheduled action at most once.

## Layout

- `src/` engine (SQLite + functions + live queries), server (Durable Object + worker), admin panel, client, React hooks
- `runtime/` the stock runtime every new project starts on (`npm run build:runtime` → `dist/project-runtime.js`,
  copied into the app as `workers/lib/project-runtime.txt`)
- `bin/enterprised.ts` the CLI
- `test/` engine, tables, indexes, platform (actions, jobs, crons, search, vectors, files, env, logs, routes) and type checks
  (`npm test`, `npm run typecheck`); `example/` uses every feature (`npm run dev`)

## Not yet

Enterprised's own sign-in for your app's users (today you bring a provider); vector search through Cloudflare Vectorize for
tables past tens of thousands of vectors; optimistic updates in the client; dev, preview and production deployments of one
project; data import and export; components (installable modules such as commerce). The public API has no rate limit of its
own yet. Each project lives in one Durable Object, so it holds at most 10 GB and its writes go through one place (relays
spread the reads, not the writes).
