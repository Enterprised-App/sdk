// Indexes and pagination: withIndex ranges, order, cursors across NULLs and ties, and this run's own writes.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Engine, FunctionError, defineFunctions, defineSchema, defineTable, type Sql } from "../src/engine.ts";
import { v } from "../src/values.ts";

const schema = defineSchema({
	posts: defineTable({ author: v.string(), score: v.optional(v.number()), title: v.string() })
		.index("by_author", ["author"]).index("by_author_score", ["author", "score"]).index("by_score", ["score"]),
});
const { query, mutation } = defineFunctions(schema);
const fns = {
	all: query({ args: { index: v.string(), desc: v.boolean(), numItems: v.number(), cursor: v.union(v.string(), v.null()) },
		handler: (ctx, a) => ctx.db.query("posts").withIndex(a.index as "by_score").order(a.desc ? "desc" : "asc").paginate({ numItems: a.numItems, cursor: a.cursor }) }),
	range: query({ handler: (ctx) => ctx.db.query("posts").withIndex("by_author_score", (q) => q.eq("author", "ann").gte("score", 2).lt("score", 5)).collect() }),
	badRange: query({ handler: (ctx) => ctx.db.query("posts").withIndex("by_author_score", (q) => q.eq("score", 1)).collect() }),
	add: mutation({ args: { author: v.string(), score: v.optional(v.number()), title: v.string() }, handler: (ctx, a) => ctx.db.insert("posts", a) }),
	// Writes, then reads its own writes through the index in the same run.
	addAndList: mutation({ handler: async (ctx) => {
		await ctx.db.insert("posts", { author: "zed", score: 0, title: "new" });
		const first = await ctx.db.query("posts").withIndex("by_score").first();
		await ctx.db.delete(first!._id);
		return (await ctx.db.query("posts").withIndex("by_score").take(3)).map((p) => p.title);
	} }),
};

function make() {
	const db = new DatabaseSync(":memory:");
	const sql: Sql = {
		exec: (q, ...b) => db.prepare(q).all(...(b as never[])) as Record<string, unknown>[],
		transaction(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
	};
	return { e: new Engine(sql, schema, fns), db };
}
const ADMIN = { identity: null, admin: true };
const DATA: [string, number | undefined][] = [["ann", 3], ["bob", undefined], ["ann", 1], ["cat", 3], ["ann", 4], ["bob", 2], ["ann", undefined], ["cat", 5], ["ann", 2], ["dan", 3]];
async function seed(e: Engine) { let i = 0; for (const [author, score] of DATA) await e.mutation("add", { author, score, title: `t${i++}` }, ADMIN); }
type P = { title: string; score?: number };
async function pages(e: Engine, index: string, desc: boolean, numItems: number) {
	const out: string[] = []; let cursor: string | null = null; let n = 0;
	for (;;) {
		const r = (await e.query("all", { index, desc, numItems, cursor }, ADMIN)) as { page: P[]; isDone: boolean; continueCursor: string };
		out.push(...r.page.map((p) => p.title)); cursor = r.continueCursor;
		if (r.isDone) return out;
		assert.ok(++n < 50, "paging never finished");
	}
}

test("withIndex sorts by the index; missing values first; ties in insert order", async () => {
	const { e } = make(); await seed(e);
	const order = (await pages(e, "by_score", false, 100));
	assert.deepEqual(order, ["t1", "t6", "t2", "t5", "t8", "t0", "t3", "t9", "t4", "t7"]);
	assert.deepEqual(await pages(e, "by_score", true, 100), [...order].reverse());
});

test("paginating gives every document once, at every page size, both ways, across NULLs and ties", async () => {
	const { e } = make(); await seed(e);
	for (const index of ["by_score", "by_author_score", "by_author"]) for (const desc of [false, true]) {
		const whole = await pages(e, index, desc, 1000);
		assert.equal(whole.length, DATA.length);
		for (const size of [1, 2, 3, 4, 7]) assert.deepEqual(await pages(e, index, desc, size), whole, `${index} ${desc ? "desc" : "asc"} by ${size}`);
	}
});

test("a range on the next field after eq", async () => {
	const { e } = make(); await seed(e);
	assert.deepEqual(((await e.query("range", {}, ADMIN)) as P[]).map((p) => p.score), [2, 3, 4]);
	await assert.rejects(e.query("badRange", {}, ADMIN), /expected "author"/);
});

test("a run sees its own inserts and deletes through an index", async () => {
	const { e } = make(); await seed(e);
	// Lowest score is t1 (missing score): deleted. Next come t6 (missing), then the new score-0 post, then t2.
	assert.deepEqual(await e.mutation("addAndList", {}, ADMIN), ["t6", "new", "t2"]);
});

test("a cursor from another index is refused", async () => {
	const { e } = make(); await seed(e);
	const r = (await e.query("all", { index: "by_score", desc: false, numItems: 2, cursor: null }, ADMIN)) as { continueCursor: string };
	await assert.rejects(e.query("all", { index: "by_author", desc: false, numItems: 2, cursor: r.continueCursor }, ADMIN), FunctionError);
});

test("SQLite uses the index", async () => {
	const { db } = make();
	const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '\\_ix\\_%' ESCAPE '\\'").all().map((r) => r.name);
	assert.equal(names.length, 3);
	const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM _docs INDEXED BY "_ix_posts__by_author_score__author_score" WHERE tbl = 'posts' AND json_extract(body, '$.author') IS ? ORDER BY json_extract(body, '$.author'), json_extract(body, '$.score'), rowid`).all("ann");
	assert.match(JSON.stringify(plan), /_ix_posts__by_author_score/);
});

test("_paginate builtin pages a whole table, newest first", async () => {
	const { e } = make(); await seed(e);
	const a = (await e.query("_paginate", { table: "posts", numItems: 4 }, ADMIN)) as { page: P[]; isDone: boolean; continueCursor: string };
	const b = (await e.query("_paginate", { table: "posts", numItems: 100, cursor: a.continueCursor }, ADMIN)) as { page: P[]; isDone: boolean };
	assert.deepEqual([...a.page, ...b.page].map((p) => p.title), DATA.map((_, i) => `t${i}`).reverse());
	assert.equal(a.isDone, false); assert.equal(b.isDone, true);
});
