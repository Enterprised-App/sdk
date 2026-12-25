// The engine: tables of JSON documents in SQLite, server functions that read and write them, and live queries.
// It runs on any SQLite that fits `Sql`: a Durable Object in production, node:sqlite in tests.
//
// Guarantees:
// - A mutation is all or nothing. Its writes are buffered and committed in one transaction when the handler
//   returns; if it throws, nothing is written.
// - Mutations run one at a time, in order, so two mutations never see each other half done.
// - Every write is checked against the table's validator, and every function's arguments against its own.
// - A live query re-runs after a mutation writes to a table it read, and its subscribers hear only real changes.
// - Search and vector indexes are written in the same transaction as the documents, so they are never behind.
// - A scheduled mutation runs exactly once: it is marked done in the transaction that commits its writes.
//   A scheduled action runs at most once.
import { nextRun, type CronSpec } from "./cron.ts";
import { checkVector, dot, ftsName, matchQuery, MAX_TERMS, normalize, termsOf, textMatches, toF32, vecName, type SearchIndexDef, type VectorIndexDef } from "./search.ts";
import { assertValid, v, ValidationError, type Id, type InferShape, type Shape, type Validator } from "./values.ts";

export type Row = Record<string, unknown>;
export interface Sql {
	exec(query: string, ...bindings: unknown[]): Row[];
	/** Runs `fn` in one transaction: every statement commits, or none does. */
	transaction<T>(fn: () => T): T;
}

// ---- Schema ----

export type Indexes = Record<string, readonly string[]>;
export type SearchIndexes = Record<string, SearchIndexDef>;
export type VectorIndexes = Record<string, VectorIndexDef>;
export type TableDef<S extends Shape = Shape, I extends Indexes = {}, SI extends SearchIndexes = {}, VI extends VectorIndexes = {}> = {
	shape: S;
	validator: Validator<InferShape<S>>;
	indexes: I;
	searchIndexes: SI;
	vectorIndexes: VI;
	/** Adds an index: queries that use it with `withIndex` read only the matching documents, in the index's order. */
	index<N extends string, const F extends readonly (keyof S & string)[]>(name: N, fields: F): TableDef<S, I & { [K in N]: F }, SI, VI>;
	/** Adds full-text search over one text field, with optional fields to filter on exactly. Query it with `withSearchIndex`. */
	searchIndex<N extends string, const SF extends keyof S & string, const FF extends readonly (keyof S & string)[] = []>(
		name: N, def: { searchField: SF; filterFields?: FF }): TableDef<S, I, SI & { [K in N]: { searchField: SF; filterFields: FF } }, VI>;
	/** Adds vector search over a field holding a list of numbers (an embedding). Search it with `ctx.vectorSearch` in an action. */
	vectorIndex<N extends string, const VF extends keyof S & string, const FF extends readonly (keyof S & string)[] = []>(
		name: N, def: { vectorField: VF; dimensions: number; filterFields?: FF }): TableDef<S, I, SI, VI & { [K in N]: { vectorField: VF; dimensions: number; filterFields: FF } }>;
};
export type Schema = Record<string, TableDef<any, any, any, any>>;
/** Names that go into SQL as written (index, table and field names), so they are checked first. */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
function tableDef(shape: Shape, indexes: Indexes, search: SearchIndexes, vectors: VectorIndexes): TableDef<any, any, any, any> {
	const fresh = (name: string, fields: readonly string[]) => {
		if (!IDENT.test(name)) throw new Error(`Index name "${name}": use letters, numbers and _`);
		if (name in indexes || name in search || name in vectors) throw new Error(`There are two indexes called "${name}"`);
		if (!fields.length || fields.some((f) => !IDENT.test(f) || !(f in shape))) throw new Error(`Index "${name}" must list fields of its table`);
	};
	return {
		shape, validator: v.object(shape), indexes, searchIndexes: search, vectorIndexes: vectors,
		index(name: string, fields: readonly string[]) {
			fresh(name, fields);
			return tableDef(shape, { ...indexes, [name]: [...fields] }, search, vectors);
		},
		searchIndex(name: string, def: { searchField: string; filterFields?: readonly string[] }) {
			fresh(name, [def.searchField, ...(def.filterFields ?? [])]);
			return tableDef(shape, indexes, { ...search, [name]: { searchField: def.searchField, filterFields: [...(def.filterFields ?? [])] } }, vectors);
		},
		vectorIndex(name: string, def: { vectorField: string; dimensions: number; filterFields?: readonly string[] }) {
			fresh(name, [def.vectorField, ...(def.filterFields ?? [])]);
			if (!Number.isInteger(def.dimensions) || def.dimensions < 2 || def.dimensions > 4096) throw new Error(`Vector index "${name}": dimensions must be a whole number from 2 to 4096`);
			return tableDef(shape, indexes, search, { ...vectors, [name]: { vectorField: def.vectorField, dimensions: def.dimensions, filterFields: [...(def.filterFields ?? [])] } });
		},
	};
}
export const defineTable = <S extends Shape>(shape: S): TableDef<S> => tableDef(shape, {}, {}, {}) as TableDef<S>;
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
/** A search: one `search` on the index's text field, then `eq` on its filter fields. */
export interface SearchFilter<D> {
	search(field: keyof D & string, query: string): SearchFilter<D>;
	eq<K extends keyof D & string>(field: K, value: D[K]): SearchFilter<D>;
}
export interface QueryBuilder<D, I extends Indexes = Indexes, SI extends SearchIndexes = SearchIndexes> {
	/** Reads through an index: only matching documents are read, sorted by the index's fields. */
	withIndex<N extends keyof I & string>(name: N, range?: (q: IndexRange<D>) => IndexRange<D>): QueryBuilder<D, I, SI>;
	/** Full-text search: the best matches first (any word; the last also as a prefix). At most 1024 results. */
	withSearchIndex<N extends keyof SI & string>(name: N, search: (q: SearchFilter<D>) => SearchFilter<D>): QueryBuilder<D, I, SI>;
	filter(keep: (doc: D) => boolean): QueryBuilder<D, I, SI>;
	order(direction: "asc" | "desc"): QueryBuilder<D, I, SI>;
	collect(): Promise<D[]>;
	take(n: number): Promise<D[]>;
	first(): Promise<D | null>;
	/** One page of results and a cursor for the next. A page can be shorter than numItems when `filter` drops some. */
	paginate(options: { numItems: number; cursor?: string | null }): Promise<Page<D>>;
}
type IndexesOf<S extends Schema, T extends TableName<S>> = S[T] extends TableDef<any, infer I, any, any> ? I : {};
type SearchOf<S extends Schema, T extends TableName<S>> = S[T] extends TableDef<any, any, infer SI, any> ? SI : {};
type VectorsOf<S extends Schema, T extends TableName<S>> = S[T] extends TableDef<any, any, any, infer VI> ? VI : {};
export interface DbReader<S extends Schema> {
	get<T extends TableName<S>>(id: Id<T>): Promise<Doc<S, T> | null>;
	query<T extends TableName<S>>(table: T): QueryBuilder<Doc<S, T>, IndexesOf<S, T>, SearchOf<S, T>>;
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

export type Kind = "query" | "mutation" | "action" | "http";
export type FunctionDef<K extends Kind = Kind, A = any, R = any> = {
	kind: K;
	args?: Validator<any>;
	handler: (ctx: any, args: A) => unknown;
	/** Internal functions can't be called from outside: only by other functions, the scheduler, crons and the owner. */
	internal?: boolean;
	/** Type only: what the client passes and gets back. */
	_args?: A;
	_returns?: R;
};

/** Plans functions to run later. Names are function names, as the client uses them. */
export interface Scheduler {
	/** Runs `name` after `ms` milliseconds (0 = as soon as this function has finished). Returns the job's id. */
	runAfter(ms: number, name: string, args?: Record<string, unknown>): Promise<Id<"_scheduled_functions">>;
	runAt(time: number | Date, name: string, args?: Record<string, unknown>): Promise<Id<"_scheduled_functions">>;
	/** Stops a job that hasn't started. */
	cancel(id: Id<"_scheduled_functions">): Promise<void>;
}
export type FileMetadata = { _id: Id<"_storage">; _creationTime: number; size: number; contentType: string | null };
export interface StorageReader {
	/** The address the file is served at, or null if there is no such file. Anyone with the address can download it. */
	getUrl(id: Id<"_storage">): Promise<string | null>;
	getMetadata(id: Id<"_storage">): Promise<FileMetadata | null>;
}
export interface StorageWriter extends StorageReader {
	/** An address the browser can POST a file to (for an hour). The answer is `{ storageId }`. */
	generateUploadUrl(): Promise<string>;
	/** Deletes the file (after this mutation commits, if it does). */
	delete(id: Id<"_storage">): Promise<void>;
}
export interface StorageActionWriter extends StorageWriter {
	store(file: Blob | ArrayBuffer | string, contentType?: string): Promise<Id<"_storage">>;
	get(id: Id<"_storage">): Promise<Blob | null>;
}
/** Restricts a vector search to documents whose filter fields match: `q.eq(field, value)`, `q.or(a, b, ...)`. */
export interface VectorFilter<D> {
	eq<K extends keyof D & string>(field: K, value: D[K]): VectorFilterExpr;
	or(...exprs: VectorFilterExpr[]): VectorFilterExpr;
}
export type VectorFilterExpr = { sql: string; params: unknown[] };
export type Env = Readonly<Record<string, string>>;

export type QueryCtx<S extends Schema> = { db: DbReader<S>; auth: Auth; storage: StorageReader; env: Env };
export type MutationCtx<S extends Schema> = { db: DbWriter<S>; auth: Auth; storage: StorageWriter; scheduler: Scheduler; env: Env };
export type ActionCtx<S extends Schema> = {
	auth: Auth;
	/** Runs a query, mutation or action by name, as the same caller. Each one is its own transaction. */
	runQuery<R = any>(name: string, args?: Record<string, unknown>): Promise<R>;
	runMutation<R = any>(name: string, args?: Record<string, unknown>): Promise<R>;
	runAction<R = any>(name: string, args?: Record<string, unknown>): Promise<R>;
	scheduler: Scheduler;
	storage: StorageActionWriter;
	env: Env;
	/** Services connected to this project (dashboard → Integrations): the platform adds the key and only reaches the service's own API host, so the code never holds the key. */
	integrations: { fetch(provider: string, path: string, init?: { method?: string; headers?: HeadersInit; body?: string | null }): Promise<Response> };
	/** The documents most similar to `vector`, best first, with a cosine `_score` from -1 to 1. */
	vectorSearch<T extends TableName<S>, N extends keyof VectorsOf<S, T> & string>(table: T, index: N, query: {
		vector: number[]; limit?: number; filter?: (q: VectorFilter<Doc<S, T>>) => VectorFilterExpr;
	}): Promise<{ _id: Id<T>; _score: number }[]>;
};

/** `const { query, mutation, action, ... } = defineFunctions(schema)`: functions whose `ctx.db` knows your tables. */
export function defineFunctions<S extends Schema>(_schema: S) {
	const make = (kind: Kind, internal: boolean) => (def: { args?: Shape; handler: (ctx: any, args: any) => unknown }) =>
		({ kind, internal, args: def.args && v.object(def.args), handler: def.handler });
	type Def<C, A extends Shape, R> = { args?: A; handler: (ctx: C, args: InferShape<A>) => R | Promise<R> };
	type Maker<K extends Kind, C, I extends boolean> = <A extends Shape = {}, R = unknown>(def: Def<C, A, R>) => FunctionDef<K, InferShape<A>, Awaited<R>> & { internal: I };
	return {
		query: make("query", false) as Maker<"query", QueryCtx<S>, false>,
		mutation: make("mutation", false) as Maker<"mutation", MutationCtx<S>, false>,
		/** Can call outside services (fetch). Reads and writes data only through runQuery and runMutation. */
		action: make("action", false) as Maker<"action", ActionCtx<S>, false>,
		internalQuery: make("query", true) as Maker<"query", QueryCtx<S>, true>,
		internalMutation: make("mutation", true) as Maker<"mutation", MutationCtx<S>, true>,
		internalAction: make("action", true) as Maker<"action", ActionCtx<S>, true>,
		/** A handler for an HTTP route (see httpRouter): gets the Request, returns a Response. */
		httpAction: (handler: (ctx: ActionCtx<S>, req: Request) => Promise<Response>) => ({ kind: "http", handler }) as FunctionDef<"http", Request, Response>,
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
	/** Tables changed other than through documents, such as "_files" when a mutation deletes a file. */
	readonly touched = new Set<string>();
	readonly writes = new Map<string, Write>();
	/** Run inside the commit's transaction (scheduled jobs, file rows), and after it (deleting stored files). */
	readonly onCommit: (() => void)[] = [];
	readonly afterCommit: (() => Promise<void>)[] = [];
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
		const cols = [...plan.fields.map((f) => col(f)), "rowid"];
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

	/** A full-text search: committed matches in FTS5's rank order, with this run's own writes laid over. */
	search(plan: Plan, limit: number, offset: number): { rows: Row[]; more: boolean } {
		const s = plan.search!;
		this.reads.add(plan.table);
		if (!s.terms.length) return { rows: [], more: false };
		const fts = ftsName(plan.table, s.index, s.field);
		const where = [`"${fts}" MATCH ?`];
		const params: unknown[] = [matchQuery(s.terms)];
		for (const [f, val] of s.eq) { where.push(`${col(f, "d.")} IS ?`); params.push(sqlValue(val)); }
		const fetch = limit + 1;
		const rows = this.engine.sql.exec(`SELECT d.id, d.created, d.body FROM "${fts}" JOIN _docs d ON d.rowid = "${fts}".rowid WHERE ${where.join(" AND ")} ORDER BY "${fts}".rank LIMIT ? OFFSET ?`, ...params, fetch, offset);
		const fits = (doc: Row) => textMatches(doc[s.field], s.terms) && s.eq.every(([f, val]) => compareValues(sqlValue(doc[f]), sqlValue(val)) === 0);
		const out: Row[] = [];
		const seen = new Set<string>();
		for (const r of rows.slice(0, limit)) {
			const id = r.id as string;
			seen.add(id);
			const w = this.writes.get(id);
			if (!w) out.push(this.toDoc(id, r.created as number, JSON.parse(r.body as string)));
			else if (w.doc && fits(w.doc)) out.push(this.toDoc(id, w.created, w.doc));
		}
		// shortcut: documents written in this mutation (not yet indexed) come after the ranked ones, on the first page only.
		if (offset === 0) for (const [id, w] of this.writes) if (w.table === plan.table && w.doc && !seen.has(id) && fits(w.doc)) out.push(this.toDoc(id, w.created, w.doc));
		return { rows: out.slice(0, limit), more: rows.length > limit };
	}

	query = (table: string) => {
		const def = this.engine.schema[table];
		if (!def) throw new FunctionError(`There is no table called "${table}"`);
		return builder(this, table, def, { table, index: null, fields: [], eq: [], desc: false }, []);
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
		checkVectors(def, value);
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
		checkVectors(def, next);
		this.writes.set(id, { table: tableOf(id), doc: next, isNew, created });
	};

	replace = async (id: string, value: Row) => {
		const def = this.table(tableOf(id));
		assertValid(def.validator, value);
		checkVectors(def, value);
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
				const def = this.engine.schema[w.table];
				const aux = !!def && (Object.keys(def.searchIndexes ?? {}).length > 0 || Object.keys(def.vectorIndexes ?? {}).length > 0);
				const rowid = () => sql.exec("SELECT rowid AS r FROM _docs WHERE id = ?", id)[0]?.r as number | undefined;
				const before = aux && !w.isNew ? rowid() : undefined;
				if (!w.doc) sql.exec("DELETE FROM _docs WHERE id = ?", id);
				else if (w.isNew) sql.exec("INSERT INTO _docs (id, tbl, created, body) VALUES (?, ?, ?, ?)", id, w.table, w.created, JSON.stringify(w.doc));
				else sql.exec("UPDATE _docs SET body = ? WHERE id = ?", JSON.stringify(w.doc), id);
				if (aux) { const r = before ?? rowid(); if (r !== undefined) this.engine.indexAux(def, w.table, r, w.doc); }
			}
			for (const f of this.onCommit) f();
		});
		return new Set([...[...this.writes.values()].map((w) => w.table), ...this.touched]);
	}
}

// ---- Queries ----

/** What a query reads: a table, optionally through an index (its fields, an eq prefix and bounds), in which direction. */
type Plan = {
	table: string; index: string | null; fields: string[]; eq: unknown[];
	lower?: { op: ">" | ">="; value: unknown }; upper?: { op: "<" | "<="; value: unknown }; desc: boolean;
	search?: { index: string; field: string; terms: string[]; eq: [string, unknown][] };
};
const MAX_SEARCH = 1024;
function checkVectors(def: TableDef<any, any, any, any>, doc: Row) {
	for (const [name, vi] of Object.entries((def.vectorIndexes ?? {}) as VectorIndexes)) {
		try { checkVector(doc[vi.vectorField], vi.dimensions, `${vi.vectorField} (vector index "${name}")`); }
		catch (e) { throw new FunctionError((e as Error).message); }
	}
}
const KEY = "\u0000key"; // a result's sort key, kept on the row until it is handed out (no field name can start with \0)
const NEW_ROWID = 2 ** 52; // documents inserted by this run sort after every committed one
const col = (field: string, alias = "") => `json_extract(${alias}body, '$.${field}')`;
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

function searchBuilder(plan: Plan, def: SearchIndexDef) {
	const s = plan.search!;
	let searched = false;
	const b: SearchFilter<Row> = {
		search(field, query) {
			if (searched) throw new FunctionError("withSearchIndex: only one search");
			if (field !== def.searchField) throw new FunctionError(`withSearchIndex: this index searches "${def.searchField}"`);
			if (typeof query !== "string") throw new FunctionError("withSearchIndex: the search must be text");
			s.terms = termsOf(query).slice(0, MAX_TERMS);
			searched = true;
			return b;
		},
		eq(field, value) {
			if (!def.filterFields.includes(field)) throw new FunctionError(`withSearchIndex: "${field}" is not a filter field of this index (${def.filterFields.join(", ") || "it has none"})`);
			s.eq.push([field, value]);
			return b;
		},
	};
	return { b, done: () => searched };
}

function builder(tx: Tx, table: string, def: TableDef<any, any, any, any>, plan: Plan, keep: ((d: Row) => boolean)[]): QueryBuilder<any, any, any> {
	const strip = (rows: Row[]) => rows.map(({ [KEY]: _k, ...doc }) => doc);
	const filtered = (rows: Row[]) => keep.reduce((acc, k) => acc.filter(k), rows);
	const take = async (n: number) => {
		if (!Number.isInteger(n) || n < 0) throw new FunctionError("take needs a whole number");
		if (plan.search) return strip(filtered(tx.search(plan, keep.length ? MAX_SEARCH : Math.min(n, MAX_SEARCH), 0).rows).slice(0, n));
		// With filters, SQL can't know how many rows to read, so read them all and stop after n.
		return strip(keep.length ? filtered(tx.select(plan).rows).slice(0, n) : tx.select(plan, n).rows);
	};
	const next = (p: Plan, k = keep) => builder(tx, table, def, p, k);
	return {
		withIndex(name, range) {
			if (plan.index || plan.search) throw new FunctionError("Use one withIndex or withSearchIndex per query");
			const fields = (def.indexes ?? {})[name];
			if (!fields) throw new FunctionError(`"${table}" has no index called "${name}"`);
			const p: Plan = { ...plan, index: name, fields: [...fields], eq: [] };
			range?.(rangeBuilder(p, [...fields]) as never);
			return next(p);
		},
		withSearchIndex(name, search) {
			if (plan.index || plan.search) throw new FunctionError("Use one withIndex or withSearchIndex per query");
			const si = (def.searchIndexes ?? {})[name] as SearchIndexDef | undefined;
			if (!si) throw new FunctionError(`"${table}" has no search index called "${name}"`);
			const p: Plan = { ...plan, search: { index: name, field: si.searchField, terms: [], eq: [] } };
			const { b, done } = searchBuilder(p, si);
			search(b as never);
			if (!done()) throw new FunctionError("withSearchIndex needs a search(field, text)");
			return next(p);
		},
		filter: (k) => next(plan, [...keep, k as (d: Row) => boolean]),
		order(d) {
			if (plan.search) throw new FunctionError("Search results come best match first; they can't be reordered");
			return next({ ...plan, desc: d === "desc" });
		},
		collect: async () => strip(filtered(plan.search ? tx.search(plan, MAX_SEARCH, 0).rows : tx.select(plan).rows)),
		take,
		first: async () => (await take(1))[0] ?? null,
		async paginate({ numItems, cursor }) {
			if (!Number.isInteger(numItems) || numItems < 1 || numItems > 1000) throw new FunctionError("numItems must be a whole number from 1 to 1000");
			if (plan.search) {
				const offset = cursor ? decodeSearchCursor(cursor, plan) : 0;
				const { rows, more } = tx.search(plan, Math.min(numItems, MAX_SEARCH - offset), offset);
				const end = offset + rows.length;
				return { page: strip(filtered(rows)), isDone: !more || end >= MAX_SEARCH, continueCursor: encodeSearchCursor(plan, end) };
			}
			const { rows, more } = tx.select(plan, numItems, cursor ? decodeCursor(cursor, plan) : undefined);
			const last = rows.at(-1)?.[KEY] as unknown[] | undefined;
			return { page: strip(filtered(rows)), isDone: !more, continueCursor: last ? encodeCursor(plan.index, last) : cursor ?? null };
		},
	};
}
// Search pages continue by position in the ranking (shortcut: a document added between pages can shift one along).
const encodeSearchCursor = (plan: Plan, offset: number) => btoa(JSON.stringify({ s: plan.search!.index, o: offset }));
function decodeSearchCursor(cursor: string, plan: Plan) {
	try {
		const c = JSON.parse(atob(cursor)) as { s: string; o: number };
		if (c.s === plan.search!.index && Number.isInteger(c.o) && c.o >= 0) return c.o;
	} catch { /* below */ }
	throw new FunctionError("That cursor belongs to a different query");
}

export type Result = { value: unknown } | { error: string };
const CACHE_SIZE = 500;
/** Same function, same arguments, same person: the same answer. */
const liveKey = (name: string, args: unknown, caller: Caller) => `${name}\u0000${JSON.stringify(args ?? {})}\u0000${caller.admin ? "admin" : caller.identity?.tokenIdentifier ?? ""}`;
type Sub = { name: string; args: unknown; caller: Caller; tables: Set<string>; last?: string; result?: Result; listeners: Set<(r: Result) => void> };

/** Where stored files live: an R2 bucket in production, a Map in tests. Keys are storage ids. */
export interface FileStore {
	put(key: string, body: Blob | ArrayBuffer | string | ReadableStream, contentType?: string): Promise<{ size: number }>;
	get(key: string): Promise<Blob | null>;
	delete(key: string): Promise<void>;
}
export type EngineOptions = {
	files?: FileStore;
	/** Calls a connected service for ctx.integrations.fetch. Absent (local runs, tests): it throws a clear error. */
	integrations?: (provider: string, path: string, init: { method?: string; headers?: [string, string][]; body?: string | null }) => Promise<Response>;
	/** Values from the worker's environment (vars and secrets) that functions see in ctx.env. */
	env?: Record<string, string>;
	crons?: CronSpec[];
	/** Called when the next due job changes, with its time (or null for none): the Durable Object sets its alarm. */
	onSchedule?: (at: number | null) => void;
	/** Called after each commit with the tables it changed (and "_logs" when a run is logged): the dashboard reloads. */
	onChange?: (tables: string[]) => void;
	now?: () => number;
};
export type Job = { id: string; at: number; name: string; args: Record<string, unknown>; kind: string;
	state: "pending" | "inProgress" | "success" | "failed" | "canceled"; cron: string | null; error: string | null; finished: number | null };
export type LogEntry = { at: number; name: string; kind: string; ms: number; error?: string };

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function sameText(a: string, b: string) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export class Engine {
	private lock: Promise<unknown> = Promise.resolve();
	private subs = new Map<string, Sub>();
	// One-off query results, until a commit changes a table they read (or the schema, settings or env change). Oldest
	// first, so the first key is the one to evict. JSON text, so a caller can't change what the next one gets.
	// shortcut: a query that reads the clock (Date.now) is cached like any other; Convex freezes time in queries for this.
	private cache = new Map<string, { tables: Set<string>; json: string }>();
	private generation = 0;
	/**
	 * The last commit's sequence number. It only grows, also across restarts (it follows the clock), so a client can say
	 * "after commit N" and a relay can tell whether it has caught up.
	 */
	seq = 0;
	private clearCache() { this.cache.clear(); this.generation++; }
	private invalidate(tables: Set<string>) {
		this.generation++;
		for (const [k, c] of this.cache) if ([...c.tables].some((t) => tables.has(t))) this.cache.delete(k);
	}
	private alarmAt: number | null | undefined;

	readonly sql: Sql;
	/** Tables from code plus tables defined as data. Code wins on a name clash. */
	schema: Schema;
	readonly functions: Record<string, unknown>;
	private code: Schema;
	private opts: EngineOptions;
	/** Successful queries, newest last: kept in memory only (they are the hot path; a row each would double their cost). */
	private queryLogs: LogEntry[] = [];
	/** The project's public address, for file URLs. Learned from requests and remembered. */
	origin = "";

	constructor(sql: Sql, schema: Schema, functions: Record<string, unknown>, opts: EngineOptions = {}) {
		this.sql = sql;
		this.code = schema;
		this.functions = functions;
		this.opts = opts;
		sql.exec("CREATE TABLE IF NOT EXISTS _docs (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL)");
		sql.exec("CREATE INDEX IF NOT EXISTS _docs_tbl ON _docs (tbl)");
		sql.exec("CREATE TABLE IF NOT EXISTS _tables (name TEXT PRIMARY KEY, fields TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS _settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS _jobs (id TEXT PRIMARY KEY, at INTEGER NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, cron TEXT, spec TEXT, error TEXT, finished INTEGER)");
		sql.exec("CREATE INDEX IF NOT EXISTS _jobs_due ON _jobs (state, at)");
		sql.exec("CREATE TABLE IF NOT EXISTS _files (id TEXT PRIMARY KEY, size INTEGER NOT NULL, type TEXT, created INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS _logs (at INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, ms INTEGER NOT NULL, error TEXT)");
		this.schema = this.loadSchema();
		this.syncIndexes(schema);
		this.origin = this.setting("origin", "");
		this.recoverJobs();
		this.syncCrons();
		this.wake();
	}

	private now() {
		return this.opts.now?.() ?? Date.now();
	}

	/** Brings SQLite in line with the declared indexes: B-tree indexes, FTS5 tables and vector tables. New ones are filled from existing documents. */
	private syncIndexes(schema: Schema) {
		const want = new Map<string, string>();
		const aux = new Map<string, { ddl: string; fill: () => void }>();
		for (const [table, def] of Object.entries(schema)) {
			const named = Object.keys(def.indexes ?? {}).length + Object.keys(def.searchIndexes ?? {}).length + Object.keys(def.vectorIndexes ?? {}).length;
			if (named && !IDENT.test(table)) throw new Error(`Table "${table}" has an index, so its name must use only letters, numbers and _`);
			for (const [name, fields] of Object.entries((def.indexes ?? {}) as Indexes)) {
				const sqlName = ixName(table, name, fields);
				want.set(sqlName, `CREATE INDEX IF NOT EXISTS "${sqlName}" ON _docs (${fields.map((f) => col(f)).join(", ")}) WHERE tbl = '${table}'`);
			}
			for (const [name, si] of Object.entries((def.searchIndexes ?? {}) as SearchIndexes)) {
				const t = ftsName(table, name, si.searchField);
				aux.set(t, { ddl: `CREATE VIRTUAL TABLE "${t}" USING fts5(body, tokenize = 'unicode61 remove_diacritics 2')`,
					fill: () => this.sql.exec(`INSERT INTO "${t}" (rowid, body) SELECT rowid, ${col(si.searchField)} FROM _docs WHERE tbl = ? AND json_type(body, '$.${si.searchField}') = 'text'`, table) });
			}
			for (const [name, vi] of Object.entries((def.vectorIndexes ?? {}) as VectorIndexes)) {
				const t = vecName(table, name, vi);
				aux.set(t, { ddl: `CREATE TABLE "${t}" (rowid INTEGER PRIMARY KEY, v BLOB NOT NULL)`,
					fill: () => { for (const r of this.sql.exec("SELECT rowid AS r, body FROM _docs WHERE tbl = ?", table)) this.putVector(t, r.r as number, (JSON.parse(r.body as string) as Row)[vi.vectorField]); } });
			}
		}
		for (const r of this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '\\_ix\\_%' ESCAPE '\\'"))
			if (!want.has(r.name as string)) this.sql.exec(`DROP INDEX "${r.name as string}"`);
		for (const ddl of want.values()) this.sql.exec(ddl);
		// FTS5 keeps shadow tables next to each search table; only the virtual table itself is ours to drop.
		const have = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND ((name LIKE '\\_fts\\_%' ESCAPE '\\' AND sql LIKE 'CREATE VIRTUAL TABLE%') OR name LIKE '\\_vec\\_%' ESCAPE '\\')").map((r) => r.name as string);
		this.sql.transaction(() => {
			for (const t of have) if (!aux.has(t)) this.sql.exec(`DROP TABLE "${t}"`);
			for (const [t, a] of aux) if (!have.includes(t)) { this.sql.exec(a.ddl); a.fill(); }
		});
	}

	/** Keeps a document's search and vector entries in step with it (called inside the commit's transaction). */
	indexAux(def: TableDef<any, any, any, any>, table: string, rowid: number, doc: Row | null) {
		for (const [name, si] of Object.entries((def.searchIndexes ?? {}) as SearchIndexes)) {
			const t = ftsName(table, name, si.searchField);
			this.sql.exec(`DELETE FROM "${t}" WHERE rowid = ?`, rowid);
			const text = doc?.[si.searchField];
			if (typeof text === "string") this.sql.exec(`INSERT INTO "${t}" (rowid, body) VALUES (?, ?)`, rowid, text);
		}
		for (const [name, vi] of Object.entries((def.vectorIndexes ?? {}) as VectorIndexes)) {
			const t = vecName(table, name, vi);
			this.sql.exec(`DELETE FROM "${t}" WHERE rowid = ?`, rowid);
			this.putVector(t, rowid, doc?.[vi.vectorField]);
		}
	}

	private putVector(t: string, rowid: number, value: unknown) {
		if (!Array.isArray(value)) return;
		const n = normalize(value as number[]);
		if (n) this.sql.exec(`INSERT INTO "${t}" (rowid, v) VALUES (?, ?)`, rowid, new Uint8Array(n.buffer));
	}

	/** The documents nearest to a vector by cosine similarity, best first. Reads committed data. */
	vectorSearch(table: string, index: string, q: { vector: number[]; limit?: number; filter?: (b: VectorFilter<Row>) => VectorFilterExpr }) {
		const vi = (this.schema[table]?.vectorIndexes ?? {})[index] as VectorIndexDef | undefined;
		if (!vi) throw new FunctionError(`"${table}" has no vector index called "${index}"`);
		try { checkVector(q?.vector, vi.dimensions, "vector"); } catch (e) { throw new FunctionError((e as Error).message); }
		const limit = q.limit ?? 10;
		if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw new FunctionError("limit must be a whole number from 1 to 256");
		const query = normalize(q.vector);
		if (!query) throw new FunctionError("The search vector can't be all zeros");
		const b: VectorFilter<Row> = {
			eq: (field, value) => {
				if (!vi.filterFields.includes(field)) throw new FunctionError(`vectorSearch: "${field}" is not a filter field of "${index}" (${vi.filterFields.join(", ") || "it has none"})`);
				return { sql: `${col(field, "d.")} IS ?`, params: [sqlValue(value)] };
			},
			or: (...xs) => (xs.length ? { sql: `(${xs.map((x) => x.sql).join(" OR ")})`, params: xs.flatMap((x) => x.params) } : { sql: "0", params: [] }),
		};
		const f = q.filter?.(b);
		const t = vecName(table, index, vi);
		// shortcut: scores every vector that passes the filter (fast to tens of thousands per table); move bigger tables to Cloudflare Vectorize.
		const rows = this.sql.exec(`SELECT d.id AS id, x.v AS v FROM "${t}" x JOIN _docs d ON d.rowid = x.rowid${f ? ` WHERE ${f.sql}` : ""}`, ...(f?.params ?? []));
		return rows.map((r) => ({ _id: r.id as string, _score: dot(query, toF32(r.v)) })).sort((a, b2) => b2._score - a._score).slice(0, limit);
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
			this.clearCache();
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
			this.clearCache();
			return { value: null, tables: new Set<string>() };
		});
	}

	// ---- Functions ----

	private fn(name: string, kind?: Kind): FunctionDef {
		const f = (this.functions[name] ?? builtins[name]) as FunctionDef | undefined;
		if (!f || typeof f !== "object" || !("handler" in f) || !(f.kind === "query" || f.kind === "mutation" || f.kind === "action")) throw new FunctionError(`There is no function called "${name}"`);
		if (kind && f.kind !== kind) throw new FunctionError(`"${name}" is a${f.kind === "action" ? "n" : ""} ${f.kind}, not a${kind === "action" ? "n" : ""} ${kind}`);
		return f;
	}

	/** A function the caller may run: internal ones only from inside (other functions, jobs) or by the owner. */
	private callable(name: string, kind: Kind | undefined, caller: Caller, inner: boolean) {
		const f = this.fn(name, kind);
		if (f.internal && !inner && !caller.admin) throw new FunctionError(`There is no function called "${name}"`);
		return f;
	}

	/** Lists the functions, for the admin panel. */
	listFunctions() {
		return Object.entries({ ...builtins, ...this.functions }).flatMap(([name, f]) => {
			const d = f as FunctionDef;
			return d?.kind === "query" || d?.kind === "mutation" || d?.kind === "action" ? [{ name, kind: d.kind, ...(d.internal ? { internal: true } : {}) }] : [];
		});
	}

	private async logged<T>(name: string, kind: string, run: () => Promise<T>): Promise<T> {
		const start = Date.now();
		let error: string | undefined;
		try { return await run(); }
		catch (e) { error = e instanceof Error ? e.message : String(e); throw e; }
		finally {
			const ms = Date.now() - start;
			if (kind === "query" && error === undefined) {
				this.queryLogs.push({ at: start, name, kind, ms });
				if (this.queryLogs.length > 1000) this.queryLogs.splice(0, this.queryLogs.length - 1000);
			} else {
				this.sql.exec("INSERT INTO _logs (at, name, kind, ms, error) VALUES (?, ?, ?, ?, ?)", start, name, kind, ms, error ?? null);
				this.opts.onChange?.(["_logs"]);
				this.sql.exec("DELETE FROM _logs WHERE rowid <= (SELECT MAX(rowid) - 1000 FROM _logs)");
			}
		}
	}

	/** The last 1000 runs, newest first: mutations, actions, HTTP calls and every error survive restarts; successful queries don't. */
	logs(): LogEntry[] {
		const stored = this.sql.exec("SELECT at, name, kind, ms, error FROM _logs ORDER BY rowid DESC LIMIT 1000")
			.map((r) => ({ at: r.at as number, name: r.name as string, kind: r.kind as string, ms: r.ms as number, ...(r.error === null ? {} : { error: r.error as string }) }));
		return [...stored, ...this.queryLogs].sort((a, b) => b.at - a.at).slice(0, 1000);
	}

	envVars(): Env {
		const { ADMIN_KEY: _hidden, ...fromWorker } = this.opts.env ?? {};
		return Object.freeze({ ...fromWorker, ...this.setting<Record<string, string>>("env", {}) });
	}

	private storageReader(reads: Set<string>): StorageReader {
		// Reading a file counts as reading "_files", so deleting it re-runs the queries (live or cached) that read it.
		return { getUrl: async (id) => (reads.add("_files"), this.fileUrl(id)), getMetadata: async (id) => (reads.add("_files"), this.fileMeta(id)) };
	}

	private scheduler(add: (write: () => void) => void): Scheduler {
		const plan = (at: number, name: string, args: Record<string, unknown> = {}) => {
			const f = this.fn(name);
			if (f.args) assertValid(f.args, args);
			if (!Number.isFinite(at)) throw new FunctionError("Give the time as milliseconds (or a Date)");
			const id = newId("_scheduled_functions");
			add(() => this.sql.exec("INSERT INTO _jobs (id, at, name, args, kind, state) VALUES (?, ?, ?, ?, ?, 'pending')", id, at, name, JSON.stringify(args), f.kind));
			return id as Id<"_scheduled_functions">;
		};
		return {
			runAfter: async (ms, name, args) => plan(this.now() + Math.max(0, Number(ms)), name, args),
			runAt: async (time, name, args) => plan(+time, name, args),
			cancel: async (id) => add(() => this.sql.exec("UPDATE _jobs SET state = 'canceled', finished = ? WHERE id = ? AND state = 'pending'", this.now(), id)),
		};
	}

	private async exec(name: string, args: unknown, kind: "query" | "mutation" | undefined, caller: Caller, inner = false) {
		const f = this.callable(name, kind, caller, inner);
		if (f.kind === "action") throw new FunctionError(`"${name}" is an action: run it with runAction, or the client's action()`);
		const a = args ?? {};
		if (f.args) assertValid(f.args, a);
		if (!(name in this.functions) && name in builtins && !caller.admin) this.checkPublicRead(a as { table?: string; id?: string }); // built-ins read raw tables
		const tx = new Tx(this, f.kind === "mutation");
		const auth: Auth = { getUserIdentity: async () => caller.identity };
		const ctx = f.kind === "mutation"
			? { db: tx.db(), auth, env: this.envVars(), scheduler: this.scheduler((w) => tx.onCommit.push(w)), storage: {
				...this.storageReader(tx.reads),
				generateUploadUrl: () => this.uploadUrl(),
				delete: async (id: string) => {
					const store = this.files();
					if (!this.fileRow(id)) return;
					tx.onCommit.push(() => this.sql.exec("DELETE FROM _files WHERE id = ?", id));
					tx.touched.add("_files");
					tx.afterCommit.push(() => store.delete(id));
				},
			} satisfies StorageWriter }
			: { db: tx.db(), auth, env: this.envVars(), storage: this.storageReader(tx.reads) };
		const value = await f.handler(ctx, a);
		return { value: value === undefined ? null : value, tx, kind: f.kind };
	}

	query(name: string, args?: unknown, caller: Caller = ANONYMOUS, inner = false) {
		// inner is in the key: an internal function's result must never be served to an outside caller.
		const key = `${liveKey(name, args, caller)}\u0000${inner ? "inner" : ""}`;
		return this.logged(name, "query", async () => {
			const hit = this.cache.get(key);
			if (hit) { this.cache.delete(key); this.cache.set(key, hit); return JSON.parse(hit.json) as unknown; }
			const gen = this.generation;
			const { value, tx } = await this.exec(name, args, "query", caller, inner);
			if (gen === this.generation) { // nothing committed while it ran
				this.cache.set(key, { tables: tx.reads, json: JSON.stringify(value) });
				if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
			}
			return value;
		});
	}

	/** Runs a mutation after every earlier one has finished, then updates the live queries it affects. */
	mutation(name: string, args?: unknown, caller: Caller = ANONYMOUS, inner = false, alsoCommit?: () => void) {
		return this.logged(name, "mutation", () => this.write(async () => {
			const { value, tx } = await this.exec(name, args, "mutation", caller, inner);
			if (alsoCommit) tx.onCommit.push(alsoCommit);
			return { value, tables: tx.commit(), after: tx.afterCommit };
		}));
	}

	/** Runs an action: not a transaction, may call outside services, reaches data through runQuery and runMutation. */
	action(name: string, args?: unknown, caller: Caller = ANONYMOUS, inner = false): Promise<unknown> {
		return this.logged(name, "action", async () => {
			const f = this.callable(name, "action", caller, inner);
			const a = args ?? {};
			if (f.args) assertValid(f.args, a);
			const value = await f.handler(this.actionCtx(caller), a);
			return value === undefined ? null : value;
		});
	}

	/** What an action or HTTP route handler gets. */
	actionCtx(caller: Caller): ActionCtx<any> {
		return {
			auth: { getUserIdentity: async () => caller.identity },
			runQuery: (n, a) => this.query(n, a, caller, true) as Promise<any>,
			runMutation: (n, a) => this.mutation(n, a, caller, true) as Promise<any>,
			runAction: (n, a) => this.action(n, a, caller, true) as Promise<any>,
			scheduler: this.scheduler((w) => { w(); this.wake(); }),
			storage: {
				...this.storageReader(new Set()) /* actions aren't cached */,
				generateUploadUrl: () => this.uploadUrl(),
				delete: (id) => this.deleteFile(id),
				store: (file, type) => this.storeFile(file, type),
				get: (id) => this.getFile(id),
			},
			env: this.envVars(),
			integrations: {
				fetch: async (provider, path, init) => {
					const call = this.opts.integrations;
					if (!call) throw new FunctionError("ctx.integrations.fetch only works on a deployed Enterprised project. Connect the service in the dashboard, then deploy.");
					const { headers, body, method } = init ?? {};
					const pairs: [string, string][] = [];
					new Headers(headers).forEach((v, k) => pairs.push([k, v]));
					return call(provider, path, { method, headers: pairs, body: body ?? null });
				},
			},
			vectorSearch: async (table, index, q) => this.vectorSearch(table, index, q as never) as never,
		};
	}

	/** Runs an HTTP route's handler. */
	http(path: string, handler: FunctionDef<"http">, req: Request, caller: Caller): Promise<Response> {
		return this.logged(`${req.method} ${path}`, "http", async () => {
			const res = await handler.handler(this.actionCtx(caller), req);
			if (!(res instanceof Response)) throw new FunctionError(`The handler for ${req.method} ${path} must return a Response`);
			return res;
		});
	}

	/** Runs any kind; used by the admin panel's function runner. */
	async run(name: string, args?: unknown, caller: Caller = { identity: null, admin: true }) {
		const kind = this.fn(name).kind;
		return kind === "query" ? this.query(name, args, caller) : kind === "mutation" ? this.mutation(name, args, caller) : this.action(name, args, caller);
	}

	private write<T>(body: () => Promise<{ value: T; tables: Set<string>; after?: (() => Promise<void>)[] }>): Promise<T> {
		const next = this.lock.then(async () => {
			const { value, tables, after } = await body();
			if (tables.size) {
				this.seq = Math.max(this.seq + 1, this.now());
				this.invalidate(tables);
			}
			this.wake();
			await this.refresh(tables);
			if (tables.size) this.opts.onChange?.([...tables]);
			for (const f of after ?? []) await f().catch((e) => console.error(e));
			return value;
		});
		this.lock = next.catch(() => {});
		return next;
	}

	// ---- Scheduled jobs and crons ----

	/** After a restart mid-job: queries and mutations never committed, so they run again; an action may have done part of its work, so it doesn't. */
	private recoverJobs() {
		this.sql.exec("UPDATE _jobs SET state = 'pending' WHERE state = 'inProgress' AND kind != 'action'");
		this.sql.exec("UPDATE _jobs SET state = 'failed', error = 'Stopped by a restart', finished = ? WHERE state = 'inProgress' AND kind = 'action'", this.now());
	}

	/** One pending job per cron. A cron that changed or was removed loses its pending job. */
	private syncCrons() {
		const crons = this.opts.crons ?? [];
		for (const c of crons) {
			const f = this.fn(c.fn); // a cron for a missing function fails at deploy, not at its first run
			if (f.args) assertValid(f.args, c.args);
		}
		const want = new Map(crons.map((c) => [c.name, JSON.stringify(c)]));
		for (const r of this.sql.exec("SELECT id, cron, spec FROM _jobs WHERE cron IS NOT NULL AND state = 'pending'"))
			if (want.get(r.cron as string) !== r.spec) this.sql.exec("DELETE FROM _jobs WHERE id = ?", r.id);
		const planned = new Set(this.sql.exec("SELECT cron FROM _jobs WHERE cron IS NOT NULL AND state IN ('pending', 'inProgress')").map((r) => r.cron as string));
		for (const c of crons) if (!planned.has(c.name)) this.planCron(c);
	}

	private planCron(c: CronSpec) {
		this.sql.exec("INSERT INTO _jobs (id, at, name, args, kind, state, cron, spec) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
			newId("_scheduled_functions"), nextRun(c.schedule, this.now()), c.fn, JSON.stringify(c.args), this.fn(c.fn).kind, c.name, JSON.stringify(c));
	}

	/** Tells the host when the next job is due, only when that changes (setting an alarm isn't free). */
	private wake() {
		const at = (this.sql.exec("SELECT MIN(at) AS at FROM _jobs WHERE state = 'pending'")[0]?.at as number | null | undefined) ?? null;
		if (at === this.alarmAt) return;
		this.alarmAt = at;
		this.opts.onSchedule?.(at);
	}

	/** Runs every job that is due (up to 100 at a time; the alarm comes straight back for more). The Durable Object calls this from its alarm. */
	async runDue() {
		const now = this.now();
		this.sql.exec("DELETE FROM _jobs WHERE finished IS NOT NULL AND finished < ?", now - 7 * 86_400_000);
		const due = this.sql.exec("SELECT id, name, args, kind, cron FROM _jobs WHERE state = 'pending' AND at <= ? ORDER BY at LIMIT 100", now);
		const actions: Promise<void>[] = [];
		for (const j of due) {
			const id = j.id as string, name = j.name as string, args = JSON.parse(j.args as string) as Record<string, unknown>;
			const done = (error?: string) => void this.sql.exec("UPDATE _jobs SET state = ?, error = ?, finished = ? WHERE id = ?", error === undefined ? "success" : "failed", error ?? null, this.now(), id);
			const fail = (e: unknown) => {
				if (!(e instanceof FunctionError || e instanceof ValidationError)) console.error(e);
				done(e instanceof Error ? e.message : String(e));
			};
			this.sql.exec("UPDATE _jobs SET state = 'inProgress' WHERE id = ?", id);
			const cron = j.cron ? this.opts.crons?.find((c) => c.name === j.cron) : undefined;
			if (cron) this.planCron(cron);
			try {
				if (j.kind === "mutation") await this.mutation(name, args, ANONYMOUS, true, () => done()); // marked done in its own commit
				else if (j.kind === "query") { await this.query(name, args, ANONYMOUS, true); done(); }
				else actions.push(this.action(name, args, ANONYMOUS, true).then(() => done(), fail));
			} catch (e) { fail(e); }
		}
		await Promise.all(actions);
		this.alarmAt = undefined; // the alarm that called us has fired: always set the next one
		this.wake();
	}

	/** Recent jobs and the crons, for the admin panel. */
	jobs() {
		const jobs = this.sql.exec("SELECT id, at, name, args, kind, state, cron, error, finished FROM _jobs ORDER BY at DESC LIMIT 200")
			.map((r) => ({ ...r, args: JSON.parse(r.args as string) }) as Job);
		const crons = (this.opts.crons ?? []).map((c) => ({ name: c.name, fn: c.fn, schedule: "every" in c.schedule ? `every ${c.schedule.every / 1000}s` : c.schedule.cron }));
		return { jobs, crons };
	}

	cancelJob(id: string) {
		this.sql.exec("UPDATE _jobs SET state = 'canceled', finished = ? WHERE id = ? AND state = 'pending'", this.now(), id);
		this.wake();
	}

	// ---- Files (R2) ----

	private files(): FileStore {
		if (!this.opts.files) throw new FunctionError("File storage is off: bind an R2 bucket as FILES in wrangler.jsonc");
		return this.opts.files;
	}

	setOrigin(origin: string) {
		if (origin && origin !== this.origin) { this.origin = origin; this.saveSetting("origin", origin); }
	}

	private fileRow(id: unknown) {
		return this.sql.exec("SELECT id, size, type, created FROM _files WHERE id = ?", String(id))[0];
	}

	fileMeta(id: unknown): FileMetadata | null {
		const r = this.fileRow(id);
		return r ? { _id: r.id as Id<"_storage">, _creationTime: r.created as number, size: r.size as number, contentType: (r.type as string | null) ?? null } : null;
	}

	fileUrl(id: unknown) {
		return this.fileRow(id) ? `${this.origin}/api/storage/${encodeURIComponent(String(id))}` : null;
	}

	async storeFile(file: Blob | ArrayBuffer | string | ReadableStream, type?: string | null) {
		const store = this.files();
		const id = newId("_storage") as Id<"_storage">;
		const contentType = type || (typeof Blob !== "undefined" && file instanceof Blob && file.type ? file.type : null);
		const { size } = await store.put(id, file, contentType ?? undefined);
		this.sql.exec("INSERT INTO _files (id, size, type, created) VALUES (?, ?, ?, ?)", id, size, contentType, this.now());
		return id;
	}

	async getFile(id: unknown) {
		return this.fileRow(id) ? this.files().get(String(id)) : null;
	}

	async deleteFile(id: unknown) {
		const store = this.files();
		if (!this.fileRow(id)) return;
		this.sql.exec("DELETE FROM _files WHERE id = ?", String(id));
		await store.delete(String(id));
		const files = new Set(["_files"]);
		this.invalidate(files);
		await this.refresh(files);
	}

	listFiles(limit = 200) {
		return this.sql.exec("SELECT id, size, type, created FROM _files ORDER BY created DESC LIMIT ?", limit)
			.map((r) => ({ _id: r.id, _creationTime: r.created, size: r.size, contentType: r.type, url: this.fileUrl(r.id) }));
	}

	private async sign(text: string) {
		let secret = this.setting<string>("fileSecret", "");
		if (!secret) { secret = b64url(crypto.getRandomValues(new Uint8Array(32))); this.saveSetting("fileSecret", secret); }
		const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text))));
	}

	/** A signed address, good for an hour, that accepts one POSTed file. */
	async uploadUrl() {
		this.files();
		const exp = this.now() + 3_600_000;
		return `${this.origin}/api/storage/upload?token=${exp}.${await this.sign(`upload:${exp}`)}`;
	}

	async upload(token: string | null, body: Blob | ArrayBuffer | string | ReadableStream, type: string | null) {
		const [exp, sig] = String(token ?? "").split(".");
		if (!(Number(exp) > this.now()) || !sig || !sameText(sig, await this.sign(`upload:${exp}`))) throw new FunctionError("This upload address has expired or isn't valid. Ask for a new one.");
		return this.storeFile(body, type);
	}

	// ---- Environment variables ----

	envInfo() {
		return { values: this.setting<Record<string, string>>("env", {}), fromWorker: Object.keys(this.opts.env ?? {}).filter((k) => k !== "ADMIN_KEY").sort() };
	}

	setEnv(values: unknown) {
		if (!values || typeof values !== "object" || Array.isArray(values)) throw new FunctionError("env must be an object of NAME → text");
		const entries = Object.entries(values as Record<string, unknown>);
		if (entries.length > 100) throw new FunctionError("At most 100 environment variables");
		for (const [k, val] of entries) {
			if (!ENV_NAME.test(k) || k === "ADMIN_KEY") throw new FunctionError(`"${k}" isn't a usable name: letters, numbers and _ (not ADMIN_KEY)`);
			if (typeof val !== "string" || val.length > 8192) throw new FunctionError(`${k} must be text, at most 8 KB`);
		}
		this.saveSetting("env", Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))));
		return this.envInfo();
	}

	// ---- Live queries ----

	/** Calls `listener` with the result now and again whenever it changes. Returns a function that stops it. */
	subscribe(name: string, args: unknown, listener: (r: Result) => void, caller: Caller = ANONYMOUS): () => void {
		// Callers share a live query only if they are the same person: a function may answer differently per user.
		const key = liveKey(name, args, caller);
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
			const { value, tx } = await this.logged(sub.name, "query", () => this.exec(sub.name, sub.args, "query", sub.caller));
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
		this.clearCache(); // public tables and env change what a query may return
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
