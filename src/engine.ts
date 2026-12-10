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

export type Indexes = Record<string, readonly string[]>;
export type TableDef<S extends Shape = Shape, I extends Indexes = {}> = {
	shape: S;
	validator: Validator<InferShape<S>>;
	indexes: I;
	/** Adds an index: queries that use it with `withIndex` read only the matching documents, in the index's order. */
	index<N extends string, const F extends readonly (keyof S & string)[]>(name: N, fields: F): TableDef<S, I & { [K in N]: F }>;
};
export type Schema = Record<string, TableDef<any, any>>;
/** Names that go into SQL as written (index, table and field names), so they are checked first. */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
function tableDef(shape: Shape, indexes: Indexes): TableDef<any, any> {
	return {
		shape, validator: v.object(shape), indexes,
		index(name: string, fields: readonly string[]) {
			if (!IDENT.test(name)) throw new Error(`Index name "${name}": use letters, numbers and _`);
			if (name in indexes) throw new Error(`There are two indexes called "${name}"`);
			if (!fields.length || fields.some((f) => !IDENT.test(f) || !(f in shape))) throw new Error(`Index "${name}" must list fields of its table`);
			return tableDef(shape, { ...indexes, [name]: [...fields] });
		},
	};
}
export const defineTable = <S extends Shape>(shape: S): TableDef<S> => tableDef(shape, {}) as TableDef<S>;
export const defineSchema = <S extends Schema>(tables: S): S => tables;

export type TableName<S extends Schema> = keyof S & string;
export type Fields<S extends Schema, T extends TableName<S>> = InferShape<S[T]["shape"]>;
export type Doc<S extends Schema, T extends TableName<S>> = Fields<S, T> & { _id: Id<T>; _creationTime: number };

// ---- What a function sees ----

/** Which part of an index to read: `eq` on its first fields in order, then at most one lower and one upper bound. */
export interface IndexRange<D> {
	eq<K extends keyof D & string>(field: K, value: D[K]): IndexRange<D>;
	gt<K extends keyof D & string>(field: K, value: D[K]): IndexRange<D>;
	gte<K extends keyof D & string>(field: K, value: D[K]): IndexRange<D>;
	lt<K extends keyof D & string>(field: K, value: D[K]): IndexRange<D>;
	lte<K extends keyof D & string>(field: K, value: D[K]): IndexRange<D>;
}
export type Page<D> = { page: D[]; isDone: boolean; continueCursor: string | null };
export interface QueryBuilder<D, I extends Indexes = Indexes> {
	/** Reads through an index: only matching documents are read, sorted by the index's fields. */
	withIndex<N extends keyof I & string>(name: N, range?: (q: IndexRange<D>) => IndexRange<D>): QueryBuilder<D, I>;
	filter(keep: (doc: D) => boolean): QueryBuilder<D, I>;
	order(direction: "asc" | "desc"): QueryBuilder<D, I>;
	collect(): Promise<D[]>;
	take(n: number): Promise<D[]>;
	first(): Promise<D | null>;
	/** One page of results and a cursor for the next. A page can be shorter than numItems when `filter` drops some. */
	paginate(options: { numItems: number; cursor?: string | null }): Promise<Page<D>>;
}
type IndexesOf<S extends Schema, T extends TableName<S>> = S[T] extends TableDef<any, infer I> ? I : {};
export interface DbReader<S extends Schema> {
	get<T extends TableName<S>>(id: Id<T>): Promise<Doc<S, T> | null>;
	query<T extends TableName<S>>(table: T): QueryBuilder<Doc<S, T>, IndexesOf<S, T>>;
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
	_paginate: { kind: "query", args: v.object({ table: v.string(), numItems: v.optional(v.number()), cursor: v.optional(v.union(v.string(), v.null())) }),
		handler: (ctx, a: { table: string; numItems?: number; cursor?: string | null }) => ctx.db.query(a.table).order("desc").paginate({ numItems: a.numItems ?? 100, cursor: a.cursor }) },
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

	/** Reads a query plan: committed rows from SQLite (through the index when there is one), with this run's own writes laid over. */
	select(plan: Plan, limit?: number, after?: unknown[]): { rows: Row[]; more: boolean } {
		this.reads.add(plan.table);
		const cols = [...plan.fields.map(col), "rowid"];
		const where = [plan.fields.length ? `tbl = '${plan.table}'` : "tbl = ?"]; // a literal lets SQLite use the index's WHERE
		const params: unknown[] = plan.fields.length ? [] : [plan.table];
		plan.eq.forEach((val, i) => { where.push(`${cols[i]} IS ?`); params.push(sqlValue(val)); });
		for (const b of [plan.lower, plan.upper]) if (b) { where.push(`${cols[plan.eq.length]} ${b.op} ?`); params.push(sqlValue(b.value)); }
		if (after) { const [sql, p] = keysetAfter(cols, after, plan.desc); where.push(sql); params.push(...p); }
		const mine = [...this.writes.values()].filter((w) => w.table === plan.table).length;
		const sqlLimit = limit === undefined ? undefined : limit + mine; // our own deletes may drop some rows
		const rows = this.engine.sql.exec(`SELECT id, created, body, rowid AS _r FROM _docs${plan.index ? ` INDEXED BY "${ixName(plan.table, plan.index, plan.fields)}"` : ""} WHERE ${where.join(" AND ")} ORDER BY ${cols.map((c) => `${c} ${plan.desc ? "DESC" : "ASC"}`).join(", ")}${sqlLimit === undefined ? "" : ` LIMIT ${sqlLimit}`}`, ...params);
		const out: { doc: Row; key: unknown[] }[] = [];
		const seen = new Set<string>();
		for (const r of rows) {
			const id = r.id as string;
			seen.add(id);
			const w = this.writes.get(id);
			const doc = w ? (w.doc ? this.toDoc(id, w.created, w.doc) : null) : this.toDoc(id, r.created as number, JSON.parse(r.body as string));
			if (doc && matches(plan, doc)) out.push({ doc, key: keyOf(plan, doc, r._r as number) });
		}
		let n = 0;
		for (const [id, w] of this.writes) {
			n++;
			if (w.table !== plan.table || !w.doc || seen.has(id)) continue;
			const doc = this.toDoc(id, w.created, w.doc);
			if (!matches(plan, doc)) continue;
			const rowid = w.isNew ? NEW_ROWID + n : (this.engine.sql.exec("SELECT rowid AS _r FROM _docs WHERE id = ?", id)[0]?._r as number);
			const key = keyOf(plan, doc, rowid);
			if (!after || compareKeys(key, after) * (plan.desc ? -1 : 1) > 0) out.push({ doc, key });
		}
		out.sort((a, b) => compareKeys(a.key, b.key) * (plan.desc ? -1 : 1));
		const more = sqlLimit !== undefined && (rows.length === sqlLimit || out.length > limit!);
		const kept = limit === undefined ? out : out.slice(0, limit);
		return { rows: kept.map((x) => ({ ...x.doc, [KEY]: x.key })), more };
	}

	query = (table: string) => {
		if (!(table in this.engine.schema)) throw new FunctionError(`There is no table called "${table}"`);
		return builder(this, table, this.engine.schema[table].indexes ?? {}, { table, index: null, fields: [], eq: [], desc: false }, []);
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

// ---- Queries ----

/** What a query reads: a table, optionally through an index (its fields, an eq prefix and bounds), in which direction. */
type Plan = {
	table: string; index: string | null; fields: string[]; eq: unknown[];
	lower?: { op: ">" | ">="; value: unknown }; upper?: { op: "<" | "<="; value: unknown }; desc: boolean;
};
const KEY = "\u0000key"; // a result's sort key, kept on the row until it is handed out (no field name can start with \0)
const NEW_ROWID = 2 ** 52; // documents inserted by this run sort after every committed one
const col = (field: string) => `json_extract(body, '$.${field}')`;
// The fields are in the name, so changing an index's fields rebuilds it.
const ixName = (table: string, index: string, fields: readonly string[]) => `_ix_${table}__${index}__${fields.join("_")}`;

/** A value as SQLite's json_extract returns it, so JavaScript and SQL compare the same things. */
function sqlValue(x: unknown): unknown {
	if (x === undefined || x === null) return null;
	if (typeof x === "boolean") return x ? 1 : 0;
	if (typeof x === "object") return JSON.stringify(x);
	return x;
}
/** SQLite's order: NULL, then numbers, then text. */
function compareValues(a: unknown, b: unknown): number {
	const rank = (x: unknown) => (x === null ? 0 : typeof x === "number" ? 1 : 2);
	const ra = rank(a), rb = rank(b);
	if (ra !== rb) return ra - rb;
	if (ra === 0) return 0;
	if (ra === 1) return (a as number) - (b as number);
	return a === b ? 0 : (a as string) < (b as string) ? -1 : 1;
}
function compareKeys(a: unknown[], b: unknown[]) {
	for (let i = 0; i < a.length; i++) { const c = compareValues(a[i], b[i]); if (c) return c; }
	return 0;
}
const keyOf = (plan: Plan, doc: Row, rowid: number) => [...plan.fields.map((f) => sqlValue(doc[f])), rowid];
function matches(plan: Plan, doc: Row) {
	if (plan.eq.some((val, i) => compareValues(sqlValue(doc[plan.fields[i]]), sqlValue(val)) !== 0)) return false;
	const v = sqlValue(doc[plan.fields[plan.eq.length]]);
	if (plan.lower && (v === null || compareValues(v, sqlValue(plan.lower.value)) < (plan.lower.op === ">" ? 1 : 0))) return false;
	if (plan.upper && (v === null || compareValues(v, sqlValue(plan.upper.value)) > (plan.upper.op === "<" ? -1 : 0))) return false;
	return true;
}
/** "Comes after this key" in SQL. Written out term by term because NULL sorts first but compares as unknown. */
function keysetAfter(cols: string[], after: unknown[], desc: boolean): [string, unknown[]] {
	const ors: string[] = [], params: unknown[] = [];
	for (let i = 0; i < cols.length; i++) {
		const ands: string[] = [];
		for (let j = 0; j < i; j++) { ands.push(`${cols[j]} IS ?`); params.push(after[j]); }
		const v = after[i];
		if (!desc) { if (v === null) ands.push(`${cols[i]} IS NOT NULL`); else { ands.push(`${cols[i]} > ?`); params.push(v); } }
		else if (v === null) ands.push("0");
		else { ands.push(`(${cols[i]} < ? OR ${cols[i]} IS NULL)`); params.push(v); }
		ors.push(`(${ands.join(" AND ")})`);
	}
	return [`(${ors.join(" OR ")})`, params];
}
const encodeCursor = (index: string | null, key: unknown[]) => btoa(JSON.stringify({ i: index, k: key })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function decodeCursor(cursor: string, plan: Plan): unknown[] {
	try {
		const c = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/"))) as { i: string | null; k: unknown[] };
		if (c.i === plan.index && Array.isArray(c.k) && c.k.length === plan.fields.length + 1) return c.k;
	} catch { /* below */ }
	throw new FunctionError("That cursor belongs to a different query");
}

function rangeBuilder(plan: Plan, fields: string[]) {
	let bounds = false;
	const next = () => fields[plan.eq.length];
	const bound = (field: string, op: string, value: unknown, side: "lower" | "upper") => {
		if (field !== next()) throw new FunctionError(`withIndex: a bound must be on "${next() ?? "(no more fields)"}", the next field of the index`);
		if (plan[side]) throw new FunctionError(`withIndex: only one ${side} bound`);
		plan[side] = { op, value } as never;
		bounds = true;
		return r;
	};
	const r: IndexRange<Row> = {
		eq(field, value) {
			if (bounds) throw new FunctionError("withIndex: eq must come before gt, gte, lt or lte");
			if (field !== next()) throw new FunctionError(`withIndex: eq must follow the index's fields in order; expected "${next() ?? "(no more fields)"}"`);
			plan.eq.push(value);
			return r;
		},
		gt: (f, v) => bound(f, ">", v, "lower"), gte: (f, v) => bound(f, ">=", v, "lower"),
		lt: (f, v) => bound(f, "<", v, "upper"), lte: (f, v) => bound(f, "<=", v, "upper"),
	};
	return r;
}

function builder(tx: Tx, table: string, indexes: Indexes, plan: Plan, keep: ((d: Row) => boolean)[]): QueryBuilder<any, any> {
	const strip = (rows: Row[]) => rows.map(({ [KEY]: _k, ...doc }) => doc);
	const filtered = (rows: Row[]) => keep.reduce((acc, k) => acc.filter(k), rows);
	const take = async (n: number) => {
		if (!Number.isInteger(n) || n < 0) throw new FunctionError("take needs a whole number");
		// With filters, SQL can't know how many rows to read, so read them all and stop after n.
		return strip(keep.length ? filtered(tx.select(plan).rows).slice(0, n) : tx.select(plan, n).rows);
	};
	return {
		withIndex(name, range) {
			if (plan.index) throw new FunctionError("withIndex can only be used once");
			const fields = indexes[name];
			if (!fields) throw new FunctionError(`"${table}" has no index called "${name}"`);
			const next: Plan = { ...plan, index: name, fields: [...fields], eq: [] };
			range?.(rangeBuilder(next, [...fields]) as never);
			return builder(tx, table, indexes, next, keep);
		},
		filter: (k) => builder(tx, table, indexes, plan, [...keep, k as (d: Row) => boolean]),
		order: (d) => builder(tx, table, indexes, { ...plan, desc: d === "desc" }, keep),
		collect: async () => strip(filtered(tx.select(plan).rows)),
		take,
		first: async () => (await take(1))[0] ?? null,
		async paginate({ numItems, cursor }) {
			if (!Number.isInteger(numItems) || numItems < 1 || numItems > 1000) throw new FunctionError("numItems must be a whole number from 1 to 1000");
			const { rows, more } = tx.select(plan, numItems, cursor ? decodeCursor(cursor, plan) : undefined);
			const last = rows.at(-1)?.[KEY] as unknown[] | undefined;
			return { page: strip(filtered(rows)), isDone: !more, continueCursor: last ? encodeCursor(plan.index, last) : cursor ?? null };
		},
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
		this.syncIndexes(schema);
	}

	/** One partial expression index per declared index; indexes no longer declared are dropped. */
	private syncIndexes(schema: Schema) {
		const want = new Map<string, string>();
		for (const [table, def] of Object.entries(schema)) for (const [name, fields] of Object.entries((def.indexes ?? {}) as Indexes)) {
			if (!IDENT.test(table)) throw new Error(`Table "${table}" has an index, so its name must use only letters, numbers and _`);
			const sqlName = ixName(table, name, fields);
			want.set(sqlName, `CREATE INDEX IF NOT EXISTS "${sqlName}" ON _docs (${fields.map(col).join(", ")}) WHERE tbl = '${table}'`);
		}
		for (const r of this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '\\_ix\\_%' ESCAPE '\\'"))
			if (!want.has(r.name as string)) this.sql.exec(`DROP INDEX "${r.name as string}"`);
		for (const ddl of want.values()) this.sql.exec(ddl);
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
