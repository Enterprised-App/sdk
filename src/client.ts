// The browser (or server) client. Types come straight from your functions file, so a wrong name, a missing
// argument or a wrong field is a compile error:
//
//   import type * as api from "../enterprised/functions";
//   const db = new EnterprisedClient<typeof api>("https://my-project.example.workers.dev");
//   await db.mutation("addTask", { text: "Ship it" });
//   const stop = db.subscribe("listTasks", {}, (tasks) => render(tasks));
//   db.setAuth(() => clerk.session?.getToken({ template: "enterprised" }));   // signed-in users: ctx.auth in functions
import type { FunctionDef } from "./engine.ts";

// Internal functions are left out: the server refuses them from outside.
type Names<F, K extends string> = { [N in keyof F & string]: F[N] extends FunctionDef<infer Kind, any, any> ? (Kind extends K ? (F[N] extends { internal: true } ? never : N) : never) : never }[keyof F & string];
export type QueryNames<F> = Names<F, "query">;
export type MutationNames<F> = Names<F, "mutation">;
export type ActionNames<F> = Names<F, "action">;
export type ArgsOf<F, N extends keyof F> = F[N] extends { _args?: infer A } ? A : never;
export type ReturnOf<F, N extends keyof F> = F[N] extends { _returns?: infer R } ? R : never;
/** No argument needed when the function takes none. */
export type ArgsParam<F, N extends keyof F> = {} extends ArgsOf<F, N> ? [args?: ArgsOf<F, N>] : [args: ArgsOf<F, N>];

type Live = { name: string; args: unknown; onUpdate: (v: any) => void; onError?: (e: Error) => void };

export class EnterprisedClient<F> {
	private ws?: WebSocket;
	private live = new Map<string, Live>();
	private waiting = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
	private seq = 0;
	/** The newest commit this client has seen (from its own writes), sent with queries so a relay never answers from before it. */
	private after = 0;
	private retry = 0;
	private closed = false;
	private getToken?: () => Promise<string | null | undefined> | string | null | undefined;
	private refreshTimer?: ReturnType<typeof setTimeout>;

	private url: string;

	constructor(url: string) {
		this.url = url.replace(/\/$/, "");
	}

	/**
	 * Signs the client in: `getToken` returns the user's ID token from your sign-in provider (or null when signed out).
	 * It is called for each request and again before the token expires. Pass null to sign out.
	 */
	setAuth(getToken: (() => Promise<string | null | undefined> | string | null | undefined) | null) {
		this.getToken = getToken ?? undefined;
		if (this.ws?.readyState === WebSocket.OPEN) void this.sendAuth(this.ws);
	}

	private async token() {
		try { return (await this.getToken?.()) || null; } catch { return null; }
	}

	/** Sends the current token over the live connection, and plans the next send a minute before it expires. */
	private async sendAuth(ws: WebSocket) {
		clearTimeout(this.refreshTimer);
		const token = await this.token();
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "auth", token }));
		const exp = token ? Number(JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp) : NaN;
		if (Number.isFinite(exp)) this.refreshTimer = setTimeout(() => this.ws === ws && void this.sendAuth(ws), Math.max(5_000, exp * 1000 - Date.now() - 60_000));
	}

	private async call(path: "query" | "mutation" | "action", name: string, args: unknown) {
		const token = await this.token();
		const headers: Record<string, string> = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
		const res = await fetch(`${this.url}/api/${path}`, { method: "POST", headers, body: JSON.stringify({ name, args: args ?? {}, ...(path === "query" && this.after ? { after: this.after } : {}) }) });
		const body = (await res.json().catch(() => ({ error: `The server answered ${res.status}` }))) as { value?: unknown; error?: string; seq?: number };
		if (typeof body.seq === "number" && body.seq > this.after) this.after = body.seq;
		if (!res.ok || body.error) throw new Error(body.error ?? `The server answered ${res.status}`);
		return body.value;
	}

	/** Runs a query once. */
	query<N extends QueryNames<F>>(name: N, ...[args]: ArgsParam<F, N>): Promise<ReturnOf<F, N>> {
		return this.call("query", name, args) as Promise<ReturnOf<F, N>>;
	}

	/** Runs a mutation. It is all or nothing: if it fails, nothing was written. */
	mutation<N extends MutationNames<F>>(name: N, ...[args]: ArgsParam<F, N>): Promise<ReturnOf<F, N>> {
		return this.call("mutation", name, args) as Promise<ReturnOf<F, N>>;
	}

	/** Runs an action (it can call outside services, so it isn't a transaction). */
	action<N extends ActionNames<F>>(name: N, ...[args]: ArgsParam<F, N>): Promise<ReturnOf<F, N>> {
		return this.call("action", name, args) as Promise<ReturnOf<F, N>>;
	}

	/** Uploads a file: `uploadUrl` comes from a mutation that returns ctx.storage.generateUploadUrl(). Returns the storage id. */
	async upload(uploadUrl: string, file: Blob): Promise<string> {
		const res = await fetch(uploadUrl, { method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file });
		const body = (await res.json().catch(() => ({ error: `The server answered ${res.status}` }))) as { storageId?: string; error?: string };
		if (!res.ok || !body.storageId) throw new Error(body.error ?? `The server answered ${res.status}`);
		return body.storageId;
	}

	/** Calls `onUpdate` with the query's result now and every time the data behind it changes. Returns a stop function. */
	subscribe<N extends QueryNames<F>>(name: N, args: ArgsOf<F, N>, onUpdate: (value: ReturnOf<F, N>) => void, onError?: (e: Error) => void): () => void {
		const id = String(++this.seq);
		this.live.set(id, { name, args: args ?? {}, onUpdate, onError });
		this.send({ type: "subscribe", id, name, args: args ?? {} });
		return () => {
			this.live.delete(id);
			this.send({ type: "unsubscribe", id });
		};
	}

	/** Closes the live connection. */
	close() {
		this.closed = true;
		clearTimeout(this.refreshTimer);
		this.ws?.close();
		for (const w of this.waiting.values()) w.reject(new Error("The client was closed"));
		this.waiting.clear();
	}

	private send(message: object) {
		const ws = this.connect();
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
		// Otherwise "open" sends every live query again, so nothing is lost.
	}

	private connect(): WebSocket {
		if (this.ws && this.ws.readyState <= WebSocket.OPEN) return this.ws;
		const ws = new WebSocket(`${this.url.replace(/^http/, "ws")}/api/ws`);
		this.ws = ws;
		ws.addEventListener("open", async () => {
			this.retry = 0;
			if (this.getToken) await this.sendAuth(ws); // before the subscriptions, so they run as the user
			if (ws.readyState !== WebSocket.OPEN) return;
			for (const [id, l] of this.live) ws.send(JSON.stringify({ type: "subscribe", id, name: l.name, args: l.args }));
		});
		ws.addEventListener("message", (event) => {
			const m = JSON.parse(String(event.data)) as { type: string; id: string; value?: unknown; error?: string };
			if (m.type === "auth" && (m as { ok?: boolean }).ok === false) for (const x of this.live.values()) x.onError?.(new Error(m.error ?? "Sign-in was refused"));
			const l = this.live.get(m.id);
			if (m.type === "result" && l) {
				if (m.error !== undefined) l.onError?.(new Error(m.error));
				else l.onUpdate(m.value);
			}
		});
		ws.addEventListener("close", () => {
			if (this.closed || !this.live.size) return;
			const wait = Math.min(10_000, 500 * 2 ** this.retry++);
			setTimeout(() => this.live.size && !this.closed && this.connect(), wait);
		});
		return ws;
	}
}
