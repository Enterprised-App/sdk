// Runs a project on Cloudflare: one Durable Object holds the data (SQLite) and runs every function, so
// writes are ordered and live queries see each change. The worker in front sends /api and /admin to it,
// serves stored files from R2, and hands your HTTP routes to it.
//
//   import { createProject } from "enterprised-sdk/server";
//   import schema from "./schema";
//   import * as functions from "./functions";
//   import crons from "./crons";      // optional: cronJobs()
//   import http from "./http";        // optional: httpRouter()
//   const { Project, worker } = createProject({ schema, functions, crons, http });
//   export { Project };
//   export default worker;
//
// wrangler.jsonc needs a Durable Object binding named PROJECT for class Project (with a new_sqlite_classes
// migration) and an ADMIN_KEY secret to open the admin panel. Optional: an R2 bucket bound as FILES for file
// storage (FILES_PREFIX puts this project's files under a folder of a shared bucket), and PUBLIC_URL when the
// project is reached through a proxy (file links are built from it).
import { DurableObject } from "cloudflare:workers";
import { adminHtml } from "./admin.ts";
import { type AuthProvider, validProviders, verifyToken } from "./auth.ts";
import type { CronJobs } from "./cron.ts";
import { Engine, FunctionError, type Caller, type FileStore, type Result, type Schema } from "./engine.ts";
import type { HttpRouter } from "./http.ts";
import { ValidationError } from "./values.ts";

export { defineFunctions, defineSchema, defineTable, FunctionError, type Doc, type UserIdentity, type ActionCtx, type MutationCtx, type QueryCtx } from "./engine.ts";
export type { AuthProvider } from "./auth.ts";
export { cronJobs } from "./cron.ts";
export { httpRouter } from "./http.ts";
export { v, type Id, type Infer } from "./values.ts";

export type ProjectEnv = { PROJECT: DurableObjectNamespace; ADMIN_KEY?: string; ASSETS?: Fetcher; FILES?: R2Bucket; FILES_PREFIX?: string; PUBLIC_URL?: string };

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
const bearer = (req: Request) => req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];

/** Same-length comparison that does not stop at the first different character. */
function sameKey(a: string, b: string) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

const r2Files = (bucket: R2Bucket, prefix = ""): FileStore => ({
	async put(key, data, contentType) {
		const o = await bucket.put(prefix + key, data as never, contentType ? { httpMetadata: { contentType } } : undefined);
		return { size: o?.size ?? 0 };
	},
	async get(key) {
		const o = await bucket.get(prefix + key);
		return o ? new Blob([await o.arrayBuffer()], { type: o.httpMetadata?.contentType ?? "" }) : null;
	},
	delete: (key) => bucket.delete(prefix + key),
});

/** The worker's vars and secrets as text, for ctx.env (bindings like PROJECT and FILES aren't text and are left out). */
const textEnv = (env: object) => Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"));

async function admin(engine: Engine, req: Request, url: URL, env: ProjectEnv, fromCode: AuthProvider[]) {
	if (url.pathname === "/admin" || url.pathname === "/admin/") return new Response(adminHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
	if (!env.ADMIN_KEY) return json({ error: "The admin panel is off. Set the ADMIN_KEY secret to turn it on." }, 503);
	if (!sameKey(bearer(req) ?? "", env.ADMIN_KEY)) return json({ error: "Wrong admin key" }, 401);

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
		if (path === "jobs") {
			if (req.method === "GET") return json(engine.jobs());
			if (req.method === "DELETE") { engine.cancelJob(String((await body(req)).id)); return json({ value: null }); }
		}
		if (path === "logs" && req.method === "GET") return json(engine.logs());
		if (path === "files") {
			if (req.method === "GET") return json(engine.listFiles());
			if (req.method === "DELETE") { await engine.deleteFile((await body(req)).id); return json({ value: null }); }
		}
		if (path === "env") {
			if (req.method === "GET") return json(engine.envInfo());
			if (req.method === "POST") return json(engine.setEnv((await body(req)).values));
		}
		return json({ error: "Not found" }, 404);
	} catch (e) {
		return failure(e);
	}
}

// Client → server: {type:"auth", token|null} | {type:"subscribe", id, name, args} | {type:"unsubscribe", id} | {type:"mutation", id, name, args}
// Server → client: {type:"result", id, value} | {type:"result", id, error} (live query), {type:"done", id, value|error} (mutation)
// and {type:"auth", ok, error?}. A browser can't put headers on a WebSocket, so the token comes as a message; when it
// changes, live queries are re-run as the new caller.
type Live = { name: string; args: unknown; stop: () => void };
type SocketState = { sid: string; caller: Caller; subs: Map<string, Live> };
const send = (ws: WebSocket, m: unknown) => {
	try { ws.send(JSON.stringify(m)); } catch { /* closed */ }
};

// Declared return type: the class is local, and declarations cannot name its protected ctx and env.
export function createProject({ schema, functions, name: objectName = "main", auth, crons, http }: {
	schema: Schema; functions: Record<string, unknown>; name?: string;
	/** Sign-in providers whose tokens this project accepts. More can be added in the dashboard's Settings. */
	auth?: { providers: AuthProvider[] };
	/** Functions that run on a schedule: cronJobs(). */
	crons?: CronJobs;
	/** Your own HTTP endpoints: httpRouter(). */
	http?: HttpRouter;
}): { Project: typeof DurableObject<ProjectEnv>; worker: ExportedHandler<ProjectEnv> } {
	const fromCode = auth ? validProviders(auth.providers) : [];
	class Project extends DurableObject<ProjectEnv> {
		engine: Engine;
		private sockets = new Map<WebSocket, SocketState>();

		constructor(ctx: DurableObjectState, env: ProjectEnv) {
			super(ctx, env);
			const sql = ctx.storage.sql;
			// Durable Objects take BLOBs as ArrayBuffer.
			const blob = (b: unknown) => (b instanceof Uint8Array ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : b);
			this.engine = new Engine({ exec: (q, ...b) => sql.exec(q, ...b.map(blob)).toArray() as Record<string, unknown>[], transaction: (fn) => ctx.storage.transactionSync(fn) }, schema, functions, {
				files: env.FILES ? r2Files(env.FILES, env.FILES_PREFIX) : undefined,
				env: textEnv(env),
				crons: crons?.jobs,
				onSchedule: (at) => void (at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at)),
				// Open dashboards reload the page they show. Their sockets are tagged "admin" and hibernate like any other.
				onChange: (tables) => { for (const ws of ctx.getWebSockets("admin")) if ((ws.deserializeAttachment() as { admin?: boolean } | null)?.admin) send(ws, { type: "changed", tables }); },
			});
			if (env.PUBLIC_URL) this.engine.setOrigin(env.PUBLIC_URL.replace(/\/$/, ""));
			// Sockets hibernate: when the object wakes, bring back each open socket's caller and live queries.
			sql.exec("CREATE TABLE IF NOT EXISTS _sockets (sid TEXT PRIMARY KEY, state TEXT NOT NULL)");
			const open = ctx.getWebSockets().filter((ws) => !ctx.getTags(ws).includes("admin")).map((ws) => this.restore(ws).sid);
			sql.exec(`DELETE FROM _sockets WHERE sid NOT IN (${open.map(() => "?").join(", ")})`, ...open);
		}

		async alarm() {
			await this.engine.runDue();
		}

		// ---- Live connections (hibernating WebSockets) ----

		private restore(ws: WebSocket): SocketState {
			const sid = (ws.deserializeAttachment() as { sid?: string } | null)?.sid ?? crypto.randomUUID();
			const row = this.ctx.storage.sql.exec("SELECT state FROM _sockets WHERE sid = ?", sid).toArray()[0];
			const saved = row ? (JSON.parse(row.state as string) as { identity: Caller["identity"]; subs: Record<string, { name: string; args: unknown }> }) : { identity: null, subs: {} };
			const st: SocketState = { sid, caller: { identity: saved.identity }, subs: new Map() };
			this.sockets.set(ws, st);
			// shortcut: each restored live query sends its current result again; clients just re-render the same data.
			for (const [id, s] of Object.entries(saved.subs)) this.start(ws, st, id, s.name, s.args);
			return st;
		}

		private save(st: SocketState) {
			const subs = Object.fromEntries([...st.subs].map(([id, s]) => [id, { name: s.name, args: s.args }]));
			this.ctx.storage.sql.exec("INSERT INTO _sockets (sid, state) VALUES (?, ?) ON CONFLICT(sid) DO UPDATE SET state = excluded.state", st.sid, JSON.stringify({ identity: st.caller.identity, subs }));
		}

		private start(ws: WebSocket, st: SocketState, id: string, name: string, args: unknown) {
			st.subs.set(id, { name, args, stop: this.engine.subscribe(name, args, (r: Result) => send(ws, { type: "result", id, ...r }), st.caller) });
		}

		async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
			if (this.ctx.getTags(ws).includes("admin")) { // a dashboard: its only message is the admin key, when no proxy added it
				let m: { type?: string; key?: unknown };
				try { m = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
				const ok = m.type === "auth" && !!this.env.ADMIN_KEY && sameKey(String(m.key ?? ""), this.env.ADMIN_KEY);
				if (ok) ws.serializeAttachment({ admin: true });
				send(ws, { type: "auth", ok });
				return;
			}
			const st = this.sockets.get(ws) ?? this.restore(ws);
			let m: { type?: string; id?: string; name?: string; args?: unknown; token?: string | null };
			try { m = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
			const id = String(m.id ?? "");
			if (m.type === "auth") {
				try {
					st.caller = await callerFor(m.token, this.engine, fromCode);
					send(ws, { type: "auth", ok: true });
				} catch (e) {
					st.caller = { identity: null };
					send(ws, { type: "auth", ok: false, error: (e as Error).message });
				}
				for (const [sid, sub] of [...st.subs]) { sub.stop(); this.start(ws, st, sid, sub.name, sub.args); }
				this.save(st);
			} else if (m.type === "subscribe" && typeof m.name === "string" && !st.subs.has(id)) {
				this.start(ws, st, id, m.name, m.args);
				this.save(st);
			} else if (m.type === "unsubscribe") {
				st.subs.get(id)?.stop();
				st.subs.delete(id);
				this.save(st);
			} else if (m.type === "mutation" && typeof m.name === "string") {
				try {
					send(ws, { type: "done", id, value: await this.engine.mutation(m.name, m.args, st.caller) });
				} catch (e) {
					const shown = e instanceof ValidationError || e instanceof FunctionError;
					if (!shown) console.error(e);
					send(ws, { type: "done", id, error: shown ? (e as Error).message : "Server error" });
				}
			}
		}

		async webSocketClose(ws: WebSocket, code: number) {
			if (this.ctx.getTags(ws).includes("admin")) { try { ws.close(code === 1005 ? 1000 : code); } catch { /* already closed */ } return; }
			const st = this.sockets.get(ws);
			for (const sub of st?.subs.values() ?? []) sub.stop();
			this.sockets.delete(ws);
			const sid = st?.sid ?? (ws.deserializeAttachment() as { sid?: string } | null)?.sid;
			if (sid) this.ctx.storage.sql.exec("DELETE FROM _sockets WHERE sid = ?", sid);
			try { ws.close(code === 1005 ? 1000 : code); } catch { /* already closed */ }
		}

		async webSocketError(ws: WebSocket) {
			await this.webSocketClose(ws, 1011);
		}

		// ---- Requests ----

		async fetch(req: Request) {
			const url = new URL(req.url);
			if (!this.env.PUBLIC_URL) this.engine.setOrigin(url.origin);
			if (url.pathname === "/admin/api/live") {
				if (req.headers.get("upgrade") !== "websocket") return json({ error: "Connect with a WebSocket" }, 426);
				if (!this.env.ADMIN_KEY) return json({ error: "The admin panel is off. Set the ADMIN_KEY secret to turn it on." }, 503);
				const pair = new WebSocketPair();
				this.ctx.acceptWebSocket(pair[1], ["admin"]);
				pair[1].serializeAttachment({ admin: sameKey(bearer(req) ?? "", this.env.ADMIN_KEY) }); // else it sends {type:"auth", key}
				return new Response(null, { status: 101, webSocket: pair[0] });
			}
			if (url.pathname.startsWith("/admin")) return admin(this.engine, req, url, this.env, fromCode);
			if (url.pathname === "/api/ws") {
				if (req.headers.get("upgrade") !== "websocket") return json({ error: "Connect with a WebSocket" }, 426);
				const pair = new WebSocketPair();
				const sid = crypto.randomUUID();
				this.ctx.acceptWebSocket(pair[1]);
				pair[1].serializeAttachment({ sid });
				this.sockets.set(pair[1], { sid, caller: { identity: null }, subs: new Map() });
				return new Response(null, { status: 101, webSocket: pair[0] });
			}
			const route = url.pathname.startsWith("/api/") ? undefined : http?.lookup(url.pathname, req.method);
			if (route) {
				let caller: Caller;
				try { caller = await callerFor(bearer(req), this.engine, fromCode); } catch (e) { return json({ error: (e as Error).message }, 401); }
				try { return await this.engine.http(url.pathname, route.handler, req, caller); } catch (e) { return failure(e); }
			}
			if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
			if (req.method !== "POST") return json({ error: "Not found" }, 404, cors);
			try {
				if (url.pathname === "/api/storage/upload") {
					const data = req.headers.get("content-length") && req.body ? req.body : await req.arrayBuffer();
					return json({ storageId: await this.engine.upload(url.searchParams.get("token"), data, req.headers.get("content-type")) }, 200, cors);
				}
				const b = await body(req);
				let caller: Caller;
				try { caller = await callerFor(bearer(req), this.engine, fromCode); } catch (e) { return json({ error: (e as Error).message }, 401, cors); }
				if (url.pathname === "/api/query") return json({ value: await this.engine.query(name(b), b.args, caller) }, 200, cors);
				if (url.pathname === "/api/mutation") return json({ value: await this.engine.mutation(name(b), b.args, caller) }, 200, cors);
				if (url.pathname === "/api/action") return json({ value: await this.engine.action(name(b), b.args, caller) }, 200, cors);
				return json({ error: "Not found" }, 404, cors);
			} catch (e) {
				return failure(e, cors);
			}
		}
	}

	const worker = {
		async fetch(req: Request, env: ProjectEnv) {
			const { pathname } = new URL(req.url);
			// Stored files are served straight from R2: ids are long and random, so the address is the permission.
			const file = req.method === "GET" && pathname.match(/^\/api\/storage\/(_storage(?::|%3A)[A-Za-z0-9]+)$/);
			if (file) {
				const o = env.FILES ? await env.FILES.get((env.FILES_PREFIX ?? "") + decodeURIComponent(file[1])) : null;
				if (!o) return json({ error: "No such file" }, 404, cors);
				return new Response(o.body, { headers: { ...cors, "content-type": o.httpMetadata?.contentType ?? "application/octet-stream", etag: o.httpEtag, "cache-control": "public, max-age=31536000, immutable" } });
			}
			const project = () => env.PROJECT.get(env.PROJECT.idFromName(objectName)).fetch(req);
			if (pathname.startsWith("/api/") || pathname.startsWith("/admin")) return project();
			if (http?.lookup(pathname, req.method)) return project();
			return env.ASSETS ? env.ASSETS.fetch(req) : json({ error: "Not found" }, 404);
		},
	} satisfies ExportedHandler<ProjectEnv>;

	return { Project, worker };
}

