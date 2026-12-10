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

## Signed-in users

Your app signs people in with any OpenID Connect provider (Clerk, Auth0, Google, Firebase, Supabase...) and hands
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

## What it guarantees

- A mutation is all or nothing, and mutations run one at a time.
- Every write is checked against the table's fields; every function's arguments against its own.
- Live queries update when a table they read changes, and only then.
- Types flow from your functions file to the client: a wrong name or field fails to compile.
- Changing a table's fields is refused if documents already in it would no longer fit.

## Layout

- `src/` engine (SQLite + functions + live queries), server (Durable Object + worker), admin panel, client, React hooks
- `runtime/` the stock runtime every new project starts on (`npm run build:runtime` → `dist/project-runtime.js`,
  copied into the app as `workers/lib/project-runtime.txt`)
- `bin/enterprised.ts` the CLI
- `test/` engine, tables and type checks (`npm test`, `npm run typecheck`)

## Not yet

Enterprised's own sign-in for your app's users (today you bring a provider), actions and scheduled jobs, file storage, WebSocket
hibernation, logs and usage in the dashboard. The public API has no rate limit of its own yet.
