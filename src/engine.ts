// The engine: tables of JSON documents in SQLite, server functions that read and write them, and live queries.
// It runs on any SQLite that fits `Sql`: a Durable Object in production, node:sqlite in tests.
//
// Guarantees:
// - A mutation is all or nothing. Its writes are buffered and committed in one transaction when the handler
//   returns; if it throws, nothing is written.
// - Mutations run one at a time, in order, so two mutations never see each other half done.
// - Every write is checked against the table's validator, and every function's arguments against its own.
// - A live query re-runs after a mutation writes to a table it read, and its subscribers hear only real changes.
import { assertValid, v, type Id, type InferShape, type Shape, type Validator } from "./values.ts";

export type Row = Record<string, unknown>;
export interface Sql {
	exec(query: string, ...bindings: unknown[]): Row[];
	/** Runs `fn` in one transaction: every statement commits, or none does. */
	transaction<T>(fn: () => T): T;
}

// ---- Schema ----

export type TableDef<S extends Shape = Shape> = { shape: S; validator: Validator<InferShape<S>> };
export type Schema = Record<string, TableDef<any>>;
export const defineTable = <S extends Shape>(shape: S): TableDef<S> => ({ shape, validator: v.object(shape) });
export const defineSchema = <S extends Schema>(tables: S): S => tables;

export type TableName<S extends Schema> = keyof S & string;
export type Fields<S extends Schema, T extends TableName<S>> = InferShape<S[T]["shape"]>;
export type Doc<S extends Schema, T extends TableName<S>> = Fields<S, T> & { _id: Id<T>; _creationTime: number };

// ---- What a function sees ----

export interface QueryBuilder<D> {
	filter(keep: (doc: D) => boolean): QueryBuilder<D>;
	order(direction: "asc" | "desc"): QueryBuilder<D>;
	collect(): Promise<D[]>;
	take(n: number): Promise<D[]>;
	first(): Promise<D | null>;
}
export interface DbReader<S extends Schema> {
	get<T extends TableName<S>>(id: Id<T>): Promise<Doc<S, T> | null>;
	query<T extends TableName<S>>(table: T): QueryBuilder<Doc<S, T>>;
}
/** Who is calling, from a verified sign-in token (see auth.ts). tokenIdentifier is unique per person per provider. */
export type UserIdentity = { subject: string; issuer: string; tokenIdentifier: string; email?: string; name?: string; [claim: string]: unknown };
export interface Auth {
	/** The signed-in caller, or null for anyone else (and for the dashboard, which acts as the owner, not a user). */
	getUserIdentity(): Promise<UserIdentity | null>;
}
/** The caller of one function run. `admin` is the owner (dashboard, MCP); the public API never sets it. */
export type Caller = { identity: UserIdentity | null; admin?: boolean };
export const ANONYMOUS: Caller = { identity: null };

export interface DbWriter<S extends Schema> extends DbReader<S> {
	insert<T extends TableName<S>>(table: T, value: Fields<S, T>): Promise<Id<T>>;
	/** Changes some fields. A field set to undefined is removed (if the table allows it to be missing). */
	patch<T extends TableName<S>>(id: Id<T>, fields: Partial<Fields<S, T>>): Promise<void>;
	replace<T extends TableName<S>>(id: Id<T>, value: Fields<S, T>): Promise<void>;
	delete(id: Id<string>): Promise<void>;
}

// ---- Functions ----

export type FunctionDef<K extends "query" | "mutation" = "query" | "mutation", A = any, R = any> = {
	kind: K;
	args?: Validator<any>;
	handler: (ctx: any, args: A) => unknown;
	/** Type only: what the client passes and gets back. */
	_args?: A;
	_returns?: R;
};

/** `const { query, mutation } = defineFunctions(schema)`: functions whose `ctx.db` knows your tables. */
export function defineFunctions<S extends Schema>(_schema: S) {
	return {
		query<A extends Shape = {}, R = unknown>(def: { args?: A; handler: (ctx: { db: DbReader<S>; auth: Auth }, args: InferShape<A>) => R | Promise<R> }) {
			return { kind: "query", args: def.args && v.object(def.args), handler: def.handler } as FunctionDef<"query", InferShape<A>, Awaited<R>>;
		},
		mutation<A extends Shape = {}, R = unknown>(def: { args?: A; handler: (ctx: { db: DbWriter<S>; auth: Auth }, args: InferShape<A>) => R | Promise<R> }) {
			return { kind: "mutation", args: def.args && v.object(def.args), handler: def.handler } as FunctionDef<"mutation", InferShape<A>, Awaited<R>>;
		},
	};
}

export class FunctionError extends Error {
	override name = "FunctionError";
}

// ---- Tables defined as data (no-code projects, MCP, the admin panel) ----

export type FieldType = "string" | "number" | "boolean" | "id" | "list" | "any";
export type FieldSpec = { type: FieldType; optional?: boolean; table?: string };
export type TableSpec = Record<string, FieldSpec>;
const FIELD_TYPES: FieldType[] = ["string", "number", "boolean", "id", "list", "any"];
const NAME = /^[a-z][a-z0-9_]{0,39}$/;

/** Turns a table spec into validators, checking the spec itself first (it may come from an agent). */
export function tableFromSpec(fields: unknown): TableDef {
	if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new FunctionError("fields must be an object of field name → { type }");
	const shape: Record<string, Validator<any>> = {};
	for (const [name, raw] of Object.entries(fields as Record<string, unknown>)) {
		if (!NAME.test(name)) throw new FunctionError(`"${name}" is not a valid field name: use lowercase letters, numbers and _ (start with a letter)`);
		const f = raw as FieldSpec;
		if (!f || !FIELD_TYPES.includes(f.type)) throw new FunctionError(`${name}: type must be one of ${FIELD_TYPES.join(", ")}`);
		if (f.type === "id" && (typeof f.table !== "string" || !NAME.test(f.table))) throw new FunctionError(`${name}: an id field needs the table it points to`);
		const base = f.type === "id" ? v.id(f.table!) : f.type === "list" ? v.array(v.any()) : v[f.type]();
		shape[name] = f.optional ? v.optional(base) : base;
	}
	return defineTable(shape);
}

const builtins: Record<string, FunctionDef> = {
	_list: { kind: "query", args: v.object({ table: v.string(), limit: v.optional(v.number()) }), handler: (ctx, a: { table: string; limit?: number }) => ctx.db.query(a.table).order("desc").take(Math.max(1, Math.min(a.limit ?? 100, 500))) },
	_get: { kind: "query", args: v.object({ id: v.string() }), handler: (ctx, a: { id: string }) => ctx.db.get(a.id) },
};

// ---- Engine ----

type Write = { table: string; doc: Row | null; isNew: boolean; created: number };

const tableOf = (id: string) => id.slice(0, id.indexOf(":"));
const newId = (table: string) => `${table}:${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
const SYSTEM = ["_id", "_creationTime"];

/** One function call's view of the data: reads see its own buffered writes. */
class Tx {
	readonly reads = new Set<string>();
	readonly writes = new Map<string, Write>();
	private engine: Engine;
	private writable: boolean;
	constructor(engine: Engine, writable: boolean) {
		this.engine = engine;
		this.writable = writable;
	}

	private toDoc(id: string, created: number, body: Row): Row {
		return { _id: id, _creationTime: created, ...body };
	}

	get = async (id: string) => {
		const table = tableOf(id);
		if (!(table in this.engine.schema)) return null;
		this.reads.add(table);
		const w = this.writes.get(id);
		if (w) return w.doc ? this.toDoc(id, w.created, w.doc) : null;
		const [row] = this.engine.sql.exec("SELECT created, body FROM _docs WHERE id = ?", id);
		return row ? this.toDoc(id, row.created as number, JSON.parse(row.body as string)) : null;
	};

	scan(table: string): Row[] {
		this.reads.add(table);
		// shortcut: every query reads its whole table; add indexes when tables pass a few thousand rows.
		const rows = this.engine.sql.exec("SELECT id, created, body FROM _docs WHERE tbl = ? ORDER BY rowid", table);
		const out: Row[] = [];
		for (const r of rows) {
			const w = this.writes.get(r.id as string);
			if (!w) out.push(this.toDoc(r.id as string, r.created as number, JSON.parse(r.body as string)));
			else if (w.doc) out.push(this.toDoc(r.id as string, w.created, w.doc));
		}
		for (const [id, w] of this.writes) if (w.isNew && w.doc && w.table === table) out.push(this.toDoc(id, w.created, w.doc));
		return out;
	}

	query = (table: string) => {
		if (!(table in this.engine.schema)) throw new FunctionError(`There is no table called "${table}"`);
		return builder(() => this.scan(table));
	};

	private table(name: string) {
		if (!this.writable) throw new FunctionError("A query cannot change data. Use a mutation.");
		const def = this.engine.schema[name];
		if (!def) throw new FunctionError(`There is no table called "${name}"`);
		return def;
	}

	insert = async (table: string, value: Row) => {
		const def = this.table(table);
		assertValid(def.validator, value);
		const id = newId(table);
		this.writes.set(id, { table, doc: { ...value }, isNew: true, created: Date.now() });
		return id;
	};

	private async existing(id: string) {
		const current = await this.get(id);
		if (!current) throw new FunctionError(`No document with id ${id}`);
		const { _id, _creationTime, ...body } = current;
		return { body, created: _creationTime as number, isNew: this.writes.get(id)?.isNew ?? false };
	}

	patch = async (id: string, fields: Row) => {
		const def = this.table(tableOf(id));
		for (const k of SYSTEM) if (k in fields) throw new FunctionError(`${k} cannot be changed`);
		const { body, created, isNew } = await this.existing(id);
		const next: Row = { ...body, ...fields };
		for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
		assertValid(def.validator, next);
		this.writes.set(id, { table: tableOf(id), doc: next, isNew, created });
	};

	replace = async (id: string, value: Row) => {
		const def = this.table(tableOf(id));
		assertValid(def.validator, value);
		const { created, isNew } = await this.existing(id);
		this.writes.set(id, { table: tableOf(id), doc: { ...value }, isNew, created });
	};

	delete = async (id: string) => {
		this.table(tableOf(id));
		const { created, isNew } = await this.existing(id);
		if (isNew) this.writes.delete(id);
		else this.writes.set(id, { table: tableOf(id), doc: null, isNew: false, created });
	};

	db() {
		const { get, query, insert, patch, replace } = this;
		return { get, query, insert, patch, replace, delete: this.delete };
	}

	commit() {
		const sql = this.engine.sql;
		sql.transaction(() => {
			for (const [id, w] of this.writes) {
				if (!w.doc) sql.exec("DELETE FROM _docs WHERE id = ?", id);
				else if (w.isNew) sql.exec("INSERT INTO _docs (id, tbl, created, body) VALUES (?, ?, ?, ?)", id, w.table, w.created, JSON.stringify(w.doc));
				else sql.exec("UPDATE _docs SET body = ? WHERE id = ?", JSON.stringify(w.doc), id);
			}
		});
		return new Set([...this.writes.values()].map((w) => w.table));
	}
}

function builder<D extends Row>(load: () => D[], keep: ((d: D) => boolean)[] = [], desc = false): QueryBuilder<D> {
	const run = () => {
		let rows = load();
		for (const k of keep) rows = rows.filter(k);
		return desc ? rows.reverse() : rows;
	};
	return {
		filter: (k) => builder(load, [...keep, k], desc),
		order: (d) => builder(load, keep, d === "desc"),
		collect: async () => run(),
		take: async (n) => run().slice(0, n),
		first: async () => run()[0] ?? null,
	};
}

export type Result = { value: unknown } | { error: string };
type Sub = { name: string; args: unknown; caller: Caller; tables: Set<string>; last?: string; result?: Result; listeners: Set<(r: Result) => void> };

export class Engine {
	private lock: Promise<unknown> = Promise.resolve();
	private subs = new Map<string, Sub>();

	readonly sql: Sql;
	/** Tables from code plus tables defined as data. Code wins on a name clash. */
	schema: Schema;
	readonly functions: Record<string, unknown>;
	private code: Schema;

	constructor(sql: Sql, schema: Schema, functions: Record<string, unknown>) {
		this.sql = sql;
		this.code = schema;
		this.functions = functions;
		sql.exec("CREATE TABLE IF NOT EXISTS _docs (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL)");
		sql.exec("CREATE INDEX IF NOT EXISTS _docs_tbl ON _docs (tbl)");
		sql.exec("CREATE TABLE IF NOT EXISTS _tables (name TEXT PRIMARY KEY, fields TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS _settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		this.schema = this.loadSchema();
	}

	private loadSchema(): Schema {
		const stored: Schema = {};
		for (const r of this.sql.exec("SELECT name, fields FROM _tables")) stored[r.name as string] = tableFromSpec(JSON.parse(r.fields as string));
		return { ...stored, ...this.code };
	}

	/** Every table and its fields. Tables from code say so and cannot be changed here. */
	tableSpecs() {
		const stored = new Map(this.sql.exec("SELECT name, fields FROM _tables").map((r) => [r.name as string, JSON.parse(r.fields as string) as TableSpec]));
		return Object.keys(this.schema).sort().map((name) => name in this.code
			? { name, fromCode: true, fields: Object.fromEntries(Object.entries(this.code[name].shape).map(([f, val]) => [f, { type: (val as Validator<any>).kind === "optional" ? "any" : (val as Validator<any>).kind, optional: (val as Validator<any>).optional ?? false }])) }
			: { name, fromCode: false, fields: stored.get(name) ?? {} });
	}

	/** Creates a table, or changes one. A change is refused if any document already in the table would no longer fit. */
	defineTable(name: string, fields: unknown) {
		return this.write(async () => {
			if (!NAME.test(name)) throw new FunctionError("Table names use lowercase letters, numbers and _, and start with a letter");
			if (name in this.code) throw new FunctionError(`"${name}" is defined in code; change it there and deploy`);
			const def = tableFromSpec(fields);
			for (const doc of this.documents(name, 100_000)) {
				const { _id, _creationTime, ...body } = doc;
				const error = def.validator.check(body, "");
				if (error) throw new FunctionError(`Document ${_id} would not fit: ${error}. Change or delete it first.`);
			}
			this.sql.exec("INSERT INTO _tables (name, fields) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET fields = excluded.fields", name, JSON.stringify(fields));
			this.schema = this.loadSchema();
			return { value: this.tableSpecs().find((t) => t.name === name), tables: new Set<string>() };
		});
	}

	/** Removes an empty table defined as data. */
	dropTable(name: string) {
		return this.write(async () => {
			if (name in this.code) throw new FunctionError(`"${name}" is defined in code`);
			if (!this.sql.exec("SELECT 1 FROM _tables WHERE name = ?", name).length) throw new FunctionError(`There is no table called "${name}"`);
			if (this.sql.exec("SELECT 1 FROM _docs WHERE tbl = ? LIMIT 1", name).length) throw new FunctionError(`"${name}" still has documents. Delete them first.`);
			this.sql.exec("DELETE FROM _tables WHERE name = ?", name);
			this.schema = this.loadSchema();
			return { value: null, tables: new Set<string>() };
		});
	}

	private fn(name: string, kind?: "query" | "mutation"): FunctionDef {
		const f = (this.functions[name] ?? builtins[name]) as FunctionDef | undefined;
		if (!f || typeof f !== "object" || !("handler" in f) || (f.kind !== "query" && f.kind !== "mutation")) throw new FunctionError(`There is no function called "${name}"`);
		if (kind && f.kind !== kind) throw new FunctionError(`"${name}" is a ${f.kind}, not a ${kind}`);
		return f;
	}

	/** Lists the functions a client may call, for the admin panel. */
	listFunctions() {
		return Object.entries({ ...builtins, ...this.functions }).flatMap(([name, f]) => {
			const k = (f as FunctionDef)?.kind;
			return k === "query" || k === "mutation" ? [{ name, kind: k }] : [];
		});
	}

	private async exec(name: string, args: unknown, kind: "query" | "mutation" | undefined, caller: Caller) {
		const f = this.fn(name, kind);
		const a = args ?? {};
		if (f.args) assertValid(f.args, a);
		if (!(name in this.functions) && name in builtins && !caller.admin) this.checkPublicRead(a as { table?: string; id?: string }); // built-ins read raw tables
		const tx = new Tx(this, f.kind === "mutation");
		const auth: Auth = { getUserIdentity: async () => caller.identity };
		const value = await f.handler({ db: tx.db(), auth }, a);
		return { value: value === undefined ? null : value, tx, kind: f.kind };
	}

	async query(name: string, args?: unknown, caller: Caller = ANONYMOUS) {
		return (await this.exec(name, args, "query", caller)).value;
	}

	/** Runs a mutation after every earlier one has finished, then updates the live queries it affects. */
	mutation(name: string, args?: unknown, caller: Caller = ANONYMOUS) {
		return this.write(async () => {
			const { value, tx } = await this.exec(name, args, "mutation", caller);
			return { value, tables: tx.commit() };
		});
	}

	/** Runs either kind; used by the admin panel's function runner. */
	async run(name: string, args?: unknown, caller: Caller = { identity: null, admin: true }) {
		return this.fn(name).kind === "query" ? this.query(name, args, caller) : this.mutation(name, args, caller);
	}

	private write<T>(body: () => Promise<{ value: T; tables: Set<string> }>): Promise<T> {
		const next = this.lock.then(async () => {
			const { value, tables } = await body();
			await this.refresh(tables);
			return value;
		});
		this.lock = next.catch(() => {});
		return next;
	}

	// ---- Live queries ----

	/** Calls `listener` with the result now and again whenever it changes. Returns a function that stops it. */
	subscribe(name: string, args: unknown, listener: (r: Result) => void, caller: Caller = ANONYMOUS): () => void {
		// Callers share a live query only if they are the same person: a function may answer differently per user.
		const key = `${name}\u0000${JSON.stringify(args ?? {})}\u0000${caller.admin ? "admin" : caller.identity?.tokenIdentifier ?? ""}`;
		let sub = this.subs.get(key);
		if (!sub) {
			sub = { name, args, caller, tables: new Set(), listeners: new Set() };
			this.subs.set(key, sub);
			void this.recompute(sub);
		} else if (sub.result) listener(sub.result);
		sub.listeners.add(listener);
		return () => {
			sub.listeners.delete(listener);
			if (!sub.listeners.size) this.subs.delete(key);
		};
	}

	private async recompute(sub: Sub) {
		let result: Result;
		try {
			const { value, tx } = await this.exec(sub.name, sub.args, "query", sub.caller);
			sub.tables = tx.reads;
			result = { value };
		} catch (e) {
			result = { error: (e as Error).message };
		}
		const json = JSON.stringify(result);
		if (json === sub.last) return;
		sub.last = json;
		sub.result = result;
		for (const l of sub.listeners) l(result);
	}

	private async refresh(tables: Set<string>) {
		for (const sub of [...this.subs.values()]) if ([...sub.tables].some((t) => tables.has(t))) await this.recompute(sub);
	}

	// ---- Settings: sign-in providers and public tables ----

	setting<T>(key: string, fallback: T): T {
		const row = this.sql.exec("SELECT value FROM _settings WHERE key = ?", key)[0];
		return row ? (JSON.parse(row.value as string) as T) : fallback;
	}

	saveSetting(key: string, value: unknown) {
		this.sql.exec("INSERT INTO _settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
	}

	/** Tables anyone may read with the built-in _list and _get, from the public API. Everything else is owner-only. */
	publicTables(): string[] {
		return this.setting<string[]>("publicTables", []);
	}

	setPublicTables(tables: unknown) {
		if (!Array.isArray(tables) || !tables.every((t) => typeof t === "string" && NAME.test(t))) throw new FunctionError("publicTables must be a list of table names");
		this.saveSetting("publicTables", [...new Set(tables as string[])].sort());
		return this.publicTables();
	}

	private checkPublicRead(a: { table?: string; id?: string }) {
		const table = a.table ?? String(a.id ?? "").split(":")[0];
		if (!this.publicTables().includes(table)) throw new FunctionError(`"${table}" is not public. The owner can make it readable by anyone in the dashboard's Settings, or read it through a function.`);
	}

	// ---- Admin: data browser ----

	tables() {
		const counts = new Map(this.sql.exec("SELECT tbl, COUNT(*) AS n FROM _docs GROUP BY tbl").map((r) => [r.tbl as string, r.n as number]));
		const names = new Set([...Object.keys(this.schema), ...counts.keys()]);
		return [...names].sort().map((name) => ({ name, count: counts.get(name) ?? 0, inSchema: name in this.schema, fields: Object.keys(this.schema[name]?.shape ?? {}) }));
	}

	documents(table: string, limit = 100, offset = 0) {
		return this.sql
			.exec("SELECT id, created, body FROM _docs WHERE tbl = ? ORDER BY rowid DESC LIMIT ? OFFSET ?", table, limit, offset)
			.map((r) => ({ _id: r.id, _creationTime: r.created, ...JSON.parse(r.body as string) }));
	}

	/** Admin writes go through the same checks, queue and live-query updates as a mutation. */
	adminWrite(change: (db: DbWriter<any>) => Promise<unknown>) {
		return this.write(async () => {
			const tx = new Tx(this, true);
			const value = await change(tx.db() as DbWriter<any>);
			return { value: value === undefined ? null : value, tables: tx.commit() };
		});
	}
}
