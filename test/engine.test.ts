// Engine checks on node:sqlite: the same engine the Durable Object runs.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Engine, FunctionError, type Sql } from "../src/engine.ts";
import * as functions from "../example/functions.ts";
import schema from "../example/schema.ts";

function engine() {
	const db = new DatabaseSync(":memory:");
	const sql: Sql = {
		exec: (q, ...b) => db.prepare(q).all(...(b as never[])) as Record<string, unknown>[],
		transaction(fn) {
			db.exec("BEGIN");
			try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
		},
	};
	return new Engine(sql, schema, functions);
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("insert, read back, patch", async () => {
	const e = engine();
	const id = (await e.mutation("addTask", { text: " Buy milk " })) as string;
	assert.match(id, /^tasks:/);
	await e.mutation("toggleTask", { id });
	const [t] = (await e.query("listTasks")) as { text: string; done: boolean }[];
	assert.equal(t.text, "Buy milk");
	assert.equal(t.done, true);
});

test("arguments and documents are validated", async () => {
	const e = engine();
	await assert.rejects(e.mutation("addTask", { text: 5 }), /text must be a string/);
	await assert.rejects(e.mutation("addTask", { text: "x", extra: 1 }), /extra is not an allowed field/);
	await assert.rejects(e.mutation("toggleTask", { id: "lists:abc" }), /id must be an id from "tasks"/);
	await assert.rejects(e.query("nope"), /no function called "nope"/);
	await assert.rejects(e.query("addTask", { text: "x" }), /is a mutation, not a query/);
	await assert.rejects(e.adminWrite((db) => db.insert("tasks", { text: "x" } as never)), /done must be true or false/);
});

test("a failed mutation writes nothing", async () => {
	const e = engine();
	await e.mutation("addTask", { text: "a" });
	// archiveOpen inserts a list and patches tasks; a missing list id makes addTask throw after a read.
	await assert.rejects(e.mutation("addTask", { text: "b", list: "lists:missing" }), /does not exist/);
	const failing = { kind: "mutation", handler: async (ctx: any) => { await ctx.db.insert("lists", { name: "half" }); throw new Error("boom"); } };
	const e2 = new Engine((e as any).sql, schema, { ...functions, failing });
	await assert.rejects(e2.mutation("failing"), /boom/);
	assert.equal(e.tables().find((t) => t.name === "lists")!.count, 0);
	assert.equal(((await e.query("listTasks")) as unknown[]).length, 1);
});

test("a mutation sees its own writes and commits them together", async () => {
	const e = engine();
	await e.mutation("addTask", { text: "a" });
	await e.mutation("addTask", { text: "b" });
	const list = await e.mutation("archiveOpen", { name: "Old" });
	const open = (await e.query("openTasks", { list })) as unknown[];
	assert.equal(open.length, 2);
});

test("mutations run one at a time", async () => {
	const e = engine();
	const id = (await e.mutation("addTask", { text: "a" })) as string;
	await Promise.all(Array.from({ length: 5 }, () => e.mutation("toggleTask", { id })));
	const [t] = (await e.query("listTasks")) as { done: boolean }[];
	assert.equal(t.done, true); // five flips from false
});

test("live queries update only when their tables change", async () => {
	const e = engine();
	const seen: unknown[] = [];
	const stop = e.subscribe("listTasks", {}, (r) => seen.push(r));
	await tick();
	assert.deepEqual(seen, [{ value: [] }]);
	await e.mutation("addTask", { text: "a" });
	assert.equal(seen.length, 2);
	await e.mutation("archiveOpen", { name: "x" }); // writes lists and tasks: tasks change
	assert.equal(seen.length, 3);
	await e.adminWrite((db) => db.insert("lists", { name: "only lists" }));
	assert.equal(seen.length, 3, "a write to another table does not re-send");
	stop();
	await e.mutation("addTask", { text: "b" });
	assert.equal(seen.length, 3, "no updates after stopping");
});

test("queries cannot write", async () => {
	const sneaky = { kind: "query", handler: (ctx: any) => ctx.db.insert("lists", { name: "x" }) };
	const e = new Engine(engine().sql, schema, { sneaky });
	await assert.rejects(e.query("sneaky"), /cannot change data/);
});

test("functions see who is calling, and live queries are kept apart per user", async () => {
	const { defineFunctions, defineSchema, defineTable } = await import("../src/engine.ts");
	const { v } = await import("../src/values.ts");
	const s2 = defineSchema({ notes: defineTable({ owner: v.string(), text: v.string() }) });
	const { query, mutation } = defineFunctions(s2);
	const fns = {
		myNotes: query({ handler: async (ctx) => {
			const me = await ctx.auth.getUserIdentity();
			if (!me) throw new FunctionError("Sign in first");
			return (await ctx.db.query("notes").collect()).filter((n) => n.owner === me.tokenIdentifier).map((n) => n.text);
		} }),
		addNote: mutation({ args: { text: v.string() }, handler: async (ctx, { text }) => {
			const me = await ctx.auth.getUserIdentity();
			if (!me) throw new FunctionError("Sign in first");
			return ctx.db.insert("notes", { owner: me.tokenIdentifier, text });
		} }),
	};
	const e = new Engine(engine().sql, s2, fns);
	const asha = { identity: { subject: "a", issuer: "https://i", tokenIdentifier: "https://i|a" } };
	const ravi = { identity: { subject: "r", issuer: "https://i", tokenIdentifier: "https://i|r" } };
	await assert.rejects(e.mutation("addNote", { text: "x" }), /Sign in first/);
	const seenA: unknown[] = [], seenR: unknown[] = [];
	e.subscribe("myNotes", {}, (r) => seenA.push(r), asha);
	e.subscribe("myNotes", {}, (r) => seenR.push(r), ravi);
	await new Promise((r) => setTimeout(r, 0));
	await e.mutation("addNote", { text: "Asha's note" }, asha);
	assert.deepEqual(seenA.at(-1), { value: ["Asha's note"] });
	assert.deepEqual(seenR.at(-1), { value: [] });
	assert.deepEqual(await e.query("myNotes", {}, ravi), []);
});
