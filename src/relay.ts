// Relays: the read fan-out tier in front of a project's one Durable Object (the primary), which does every write in order.
// Clients' WebSockets and one-off queries go to the relay in their Cloudflare location. A relay keeps ONE upstream
// subscription per distinct (user, query, args) and sends each result to every client watching it, so many viewers of
// the same data cost the primary one subscription per relay, and repeated queries are answered at the edge.
//
// Consistency: the primary numbers commits (Engine.seq). It sends a query's new result before it sends {type:"seq"} and
// before a mutation's {type:"done"}, all on one socket, so when a relay has seen seq N, every result it holds includes
// commit N. Clients that wrote over HTTP say "after N", and the relay waits for N (or the caller asks the primary).
//
// This file is the relay's logic with no Workers APIs (tested with node --test); server.ts wraps it in a Durable Object.
import type { Result } from "./engine.ts";

export type Identity = { ok: true; identity: string } | { ok: false; error: string };
type Listener = (r: Result) => void;
type Shared = { name: string; args: unknown; token: string | null; result?: Result; listeners: Set<Listener>; idle?: ReturnType<typeof setTimeout> };
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/** How long a query nobody is watching stays subscribed, so the next request for it is answered from memory. */
export const LINGER_MS = 30_000;
const IDENTITY_MS = 60_000;

export class RelayCore {
	/** The highest commit this relay has fully caught up with. */
	seen = 0;
	private shared = new Map<string, Shared>();
	private pending = new Map<string, Pending>();
	private waiters = new Set<{ seq: number; done: (ok: boolean) => void }>();
	private identities = new Map<string, { at: number; p: Promise<Identity> }>();
	private send: ((m: object) => void) | null = null;
	private n = 0;

	private readonly now: () => number;
	private readonly linger: number;

	constructor(now: () => number = Date.now, linger = LINGER_MS) {
		this.now = now;
		this.linger = linger;
	}

	get connected() { return this.send !== null; }
	/** Shared upstream subscriptions (for tests and the relay's own bookkeeping). */
	get size() { return this.shared.size; }

	/** The upstream socket is open: (re)send every subscription. */
	up(send: (m: object) => void) {
		this.send = send;
		for (const [key, s] of this.shared) send({ type: "sub", key, name: s.name, args: s.args, token: s.token });
	}

	/** The upstream socket closed: results may be stale and calls in flight are lost. */
	down() {
		this.send = null;
		for (const s of this.shared.values()) s.result = undefined;
		for (const [id, p] of this.pending) { this.pending.delete(id); p.reject(new Error("The connection to the project was lost. Try again.")); }
		this.identities.clear();
	}

	/** A message from the primary. */
	receive(m: { type?: string; key?: string; id?: string; seq?: number; value?: unknown; error?: string; ok?: boolean; identity?: string }) {
		if (m.type === "result" && m.key) {
			const s = this.shared.get(m.key);
			if (!s) return;
			s.result = m.error !== undefined ? { error: m.error } : { value: m.value };
			for (const l of [...s.listeners]) l(s.result);
		} else if (m.type === "done" && m.id) {
			this.advance(m.seq);
			const p = this.pending.get(m.id);
			this.pending.delete(m.id);
			if (m.error !== undefined) p?.reject(new Error(m.error)); else p?.resolve(m.value);
		} else if (m.type === "authed" && m.id) {
			const p = this.pending.get(m.id);
			this.pending.delete(m.id);
			p?.resolve(m.ok ? { ok: true, identity: m.identity ?? "" } : { ok: false, error: m.error ?? "Sign-in was refused" });
		} else if (m.type === "seq") this.advance(m.seq);
	}

	private advance(seq: unknown) {
		if (typeof seq !== "number" || seq <= this.seen) return;
		this.seen = seq;
		for (const w of [...this.waiters]) if (w.seq <= seq) { this.waiters.delete(w); w.done(true); }
	}

	private request<T>(m: object): Promise<T> {
		if (!this.send) return Promise.reject(new Error("The project is reconnecting. Try again."));
		const id = String(++this.n);
		const p = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve, reject }));
		this.send({ ...m, id });
		return p;
	}

	/** Who a token belongs to ("" for nobody), checked by the primary and remembered for a minute. */
	identify(token: string | null): Promise<Identity> {
		if (!token) return Promise.resolve({ ok: true, identity: "" });
		const hit = this.identities.get(token);
		if (hit && this.now() - hit.at < IDENTITY_MS) return hit.p;
		const p = this.request<Identity>({ type: "auth", token });
		this.identities.set(token, { at: this.now(), p });
		p.then((r) => { if (!r.ok) this.identities.delete(token); }, () => this.identities.delete(token));
		return p;
	}

	/** Watches a query as a user. The listener gets the current result now (if there is one) and every new one. */
	subscribe(identity: string, token: string | null, name: string, args: unknown, listener: Listener): () => void {
		const key = `${identity}\u0000${name}\u0000${JSON.stringify(args ?? {})}`;
		let s = this.shared.get(key);
		if (!s) {
			s = { name, args: args ?? {}, token, listeners: new Set() };
			this.shared.set(key, s);
			this.send?.({ type: "sub", key, name, args: s.args, token });
		}
		if (s.idle) { clearTimeout(s.idle); s.idle = undefined; }
		s.listeners.add(listener);
		if (s.result) listener(s.result);
		const shared = s;
		return () => {
			shared.listeners.delete(listener);
			if (shared.listeners.size || shared.idle) return;
			shared.idle = setTimeout(() => {
				if (shared.listeners.size || this.shared.get(key) !== shared) return;
				this.shared.delete(key);
				this.send?.({ type: "unsub", key });
			}, this.linger);
		};
	}

	/** Resolves true once commit seq has been seen, or false after ms. */
	caught(seq: number, ms: number): Promise<boolean> {
		if (!seq || seq <= this.seen) return Promise.resolve(true);
		return new Promise((resolve) => {
			const w = { seq, done: (ok: boolean) => { clearTimeout(t); resolve(ok); } };
			const t = setTimeout(() => { this.waiters.delete(w); resolve(false); }, ms);
			this.waiters.add(w);
		});
	}

	/**
	 * A one-off query answered at the edge: the current result of the shared subscription (subscribing if needed). null
	 * means the relay can't answer consistently right now (not caught up with `after`, or no result in time): ask the
	 * primary instead.
	 */
	async once(identity: string, token: string | null, name: string, args: unknown, after = 0, ms = 1000): Promise<Result | null> {
		if (!this.connected || !(await this.caught(after, ms))) return null;
		let stop = () => {};
		const result = await new Promise<Result | null>((resolve) => {
			const t = setTimeout(() => resolve(null), ms);
			stop = this.subscribe(identity, token, name, args, (r) => { clearTimeout(t); resolve(r); });
		});
		stop();
		return result;
	}

	/** Runs a mutation, action or query on the primary as the token's user. */
	call(kind: "query" | "mutation" | "action", name: string, args: unknown, token: string | null): Promise<unknown> {
		return this.request({ type: "call", kind, name, args: args ?? {}, token });
	}
}
