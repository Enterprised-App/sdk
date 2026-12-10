// Runs a project on Cloudflare: one Durable Object holds the data (SQLite) and runs every function, so
// writes are ordered and live queries see each change. The worker in front sends /api and /admin to it.
//
//   import { createProject } from "enterprised-sdk/server";
//   import schema from "./schema";
//   import * as functions from "./functions";
//   const { Project, worker } = createProject({ schema, functions });
//   export { Project };
//   export default worker;
//
// wrangler.jsonc needs a Durable Object binding named PROJECT for class Project (with a new_sqlite_classes
// migration), and an ADMIN_KEY secret to open the admin panel.
import { DurableObject } from "cloudflare:workers";
import { adminHtml } from "./admin.ts";
import { type AuthProvider, validProviders, verifyToken } from "./auth.ts";
import { Engine, FunctionError, type Caller, type Result, type Schema } from "./engine.ts";
import { ValidationError } from "./values.ts";

export { defineFunctions, defineSchema, defineTable, FunctionError, type Doc, type UserIdentity } from "./engine.ts";
export type { AuthProvider } from "./auth.ts";
export { v, type Id, type Infer } from "./values.ts";

export type ProjectEnv = { PROJECT: DurableObjectNamespace; ADMIN_KEY?: string; ASSETS?: Fetcher };

const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization" };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Errors a caller may see in full; anything else is logged and reported as a plain server error. */
function failure(e: unknown, headers: Record<string, string> = {}) {
	if (e instanceof ValidationError || e instanceof FunctionError) return json({ error: e.message }, 400, headers);
	console.error(e);
	return json({ error: "Server error" }, 500, headers);
}

async function body(req: Request): Promise<Record<string, unknown>> {
	try {
		const b = await req.json();
		return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
	} catch {
		throw new FunctionError("The request body must be JSON");
	}
}

const name = (b: Record<string, unknown>) => {
	if (typeof b.name !== "string") throw new FunctionError("Say which function to run in `name`");
	return b.name;
};

/** Providers from code (createProject's auth option) plus those the owner added in the dashboard or over MCP. */
const providersOf = (engine: Engine, fromCode: AuthProvider[]) => [...fromCode, ...engine.setting<AuthProvider[]>("authProviders", [])];

/** The public caller for a token: anonymous without one, refused (FunctionError) if it doesn't check out. */
async function callerFor(token: string | null | undefined, engine: Engine, fromCode: AuthProvider[]): Promise<Caller> {
	if (!token) return { identity: null };
	const providers = providersOf(engine, fromCode);
	if (!providers.length) throw new FunctionError("This project has no sign-in provider set up, so it can't accept sign-in tokens");
	return { identity: await verifyToken(token, providers) };
}

/** Same-length comparison that does not stop at the first different character. */
function sameKey(a: string, b: string) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

// Client → server: {type:"auth", token|null} | {type:"subscribe", id, name, args} | {type:"unsubscribe", id} | {type:"mutation", id, name, args}
// Server → client: {type:"result", id, value} | {type:"result", id, error} (live query), {type:"done", id, value|error} (mutation)
// and {type:"auth", ok, error?}. A browser can't put headers on a WebSocket, so the token comes as a message; when it
// changes, live queries are re-run as the new caller.
function socket(engine: Engine, fromCode: AuthProvider[]) {
	const pair = new WebSocketPair();
	const ws = pair[1];
	// shortcut: plain WebSockets keep the object awake while clients are connected; move to the hibernation API
	// (subscriptions saved with serializeAttachment) when idle connections start to cost money.
	ws.accept();
	const subs = new Map<string, { name: string; args: unknown; stop: () => void }>();
	let caller: Caller = { identity: null };
	const start = (id: string, name: string, args: unknown) =>
		subs.set(id, { name, args, stop: engine.subscribe(name, args, (r: Result) => send({ type: "result", id, ...r }), caller) });
	const send = (m: unknown) => {
		try { ws.send(JSON.stringify(m)); } catch { /* closed */ }
	};
	ws.addEventListener("message", async (event) => {
		let m: { type?: string; id?: string; name?: string; args?: unknown };
		try { m = JSON.parse(String(event.data)); } catch { return; }
		const id = String(m.id ?? "");
		if (m.type === "auth") {
			try {
				caller = await callerFor((m as { token?: string | null }).token, engine, fromCode);
				send({ type: "auth", ok: true });
			} catch (e) {
				caller = { identity: null };
				send({ type: "auth", ok: false, error: (e as Error).message });
			}
			for (const [sid, sub] of [...subs]) { sub.stop(); start(sid, sub.name, sub.args); }
		} else if (m.type === "subscribe" && typeof m.name === "string" && !subs.has(id)) {
			start(id, m.name, m.args);
		} else if (m.type === "unsubscribe") {
			subs.get(id)?.stop();
			subs.delete(id);
		} else if (m.type === "mutation" && typeof m.name === "string") {
			try {
				send({ type: "done", id, value: await engine.mutation(m.name, m.args, caller) });
			} catch (e) {
				const shown = e instanceof ValidationError || e instanceof FunctionError;
				if (!shown) console.error(e);
				send({ type: "done", id, error: shown ? (e as Error).message : "Server error" });
			}
		}
	});
	ws.addEventListener("close", () => {
		for (const sub of subs.values()) sub.stop();
		subs.clear();
	});
	return new Response(null, { status: 101, webSocket: pair[0] });
}

async function admin(engine: Engine, req: Request, url: URL, env: ProjectEnv, fromCode: AuthProvider[]) {
	if (url.pathname === "/admin" || url.pathname === "/admin/") return new Response(adminHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
	if (!env.ADMIN_KEY) return json({ error: "The admin panel is off. Set the ADMIN_KEY secret to turn it on." }, 503);
	const given = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
	if (!sameKey(given, env.ADMIN_KEY)) return json({ error: "Wrong admin key" }, 401);

	const path = url.pathname.slice("/admin/api/".length);
	try {
		if (path === "tables" && req.method === "GET") return json(engine.tables());
		if (path === "functions" && req.method === "GET") return json(engine.listFunctions());
		if (path === "schema") {
			if (req.method === "GET") return json(engine.tableSpecs());
			const b = await body(req);
			if (req.method === "POST") return json({ value: await engine.defineTable(String(b.table), b.fields) });
			if (req.method === "DELETE") return json({ value: await engine.dropTable(String(b.table)) });
		}
		if (path === "settings") {
			if (req.method === "POST") {
				const b = await body(req);
				if (b.providers !== undefined) engine.saveSetting("authProviders", validProviders(b.providers));
				if (b.publicTables !== undefined) engine.setPublicTables(b.publicTables);
			}
			if (req.method === "GET" || req.method === "POST") return json({ providers: engine.setting("authProviders", []), providersFromCode: fromCode, publicTables: engine.publicTables() });
		}
		if (path === "run" && req.method === "POST") {
			const b = await body(req);
			return json({ value: await engine.run(name(b), b.args) });
		}
		if (path === "documents") {
			if (req.method === "GET") return json(engine.documents(url.searchParams.get("table") ?? "", Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100), Number(url.searchParams.get("offset") ?? 0) || 0));
			const b = await body(req);
			if (req.method === "POST") return json({ value: await engine.adminWrite((db) => db.insert(String(b.table), b.value as never)) });
			if (req.method === "PATCH") return json({ value: await engine.adminWrite((db) => db.patch(String(b.id) as never, b.fields as never)) });
			if (req.method === "DELETE") return json({ value: await engine.adminWrite((db) => db.delete(String(b.id) as never)) });
		}
		return json({ error: "Not found" }, 404);
	} catch (e) {
		return failure(e);
	}
}

// Declared return type: the class is local, and declarations cannot name its protected ctx and env.
export function createProject({ schema, functions, name: objectName = "main", auth }: {
	schema: Schema; functions: Record<string, unknown>; name?: string;
	/** Sign-in providers whose tokens this project accepts. More can be added in the dashboard's Settings. */
	auth?: { providers: AuthProvider[] };
}): { Project: typeof DurableObject<ProjectEnv>; worker: ExportedHandler<ProjectEnv> } {
	const fromCode = auth ? validProviders(auth.providers) : [];
	class Project extends DurableObject<ProjectEnv> {
		engine: Engine;
		constructor(ctx: DurableObjectState, env: ProjectEnv) {
			super(ctx, env);
			const sql = ctx.storage.sql;
			this.engine = new Engine({ exec: (q, ...b) => sql.exec(q, ...b).toArray() as Record<string, unknown>[], transaction: (fn) => ctx.storage.transactionSync(fn) }, schema, functions);
		}

		async fetch(req: Request) {
			const url = new URL(req.url);
			if (url.pathname.startsWith("/admin")) return admin(this.engine, req, url, this.env, fromCode);
			if (url.pathname === "/api/ws") return req.headers.get("upgrade") === "websocket" ? socket(this.engine, fromCode) : json({ error: "Connect with a WebSocket" }, 426);
			if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
			if (req.method !== "POST") return json({ error: "Not found" }, 404, cors);
			try {
				const b = await body(req);
				let caller: Caller;
				try { caller = await callerFor(req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], this.engine, fromCode); }
				catch (e) { return json({ error: (e as Error).message }, 401, cors); }
				if (url.pathname === "/api/query") return json({ value: await this.engine.query(name(b), b.args, caller) }, 200, cors);
				if (url.pathname === "/api/mutation") return json({ value: await this.engine.mutation(name(b), b.args, caller) }, 200, cors);
				return json({ error: "Not found" }, 404, cors);
			} catch (e) {
				return failure(e, cors);
			}
		}
	}

	const worker = {
		async fetch(req: Request, env: ProjectEnv) {
			const { pathname } = new URL(req.url);
			if (pathname.startsWith("/api/") || pathname.startsWith("/admin")) return env.PROJECT.get(env.PROJECT.idFromName(objectName)).fetch(req);
			return env.ASSETS ? env.ASSETS.fetch(req) : json({ error: "Not found" }, 404);
		},
	} satisfies ExportedHandler<ProjectEnv>;

	return { Project, worker };
}
