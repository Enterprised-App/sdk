// Actions, scheduling, crons, full-text and vector search, files, env, logs and HTTP routes, on node:sqlite.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { cronJobs, nextRun, parseCron } from "../src/cron.ts";
import { Engine, FunctionError, defineFunctions, defineSchema, defineTable, type EngineOptions, type FileStore, type Sql } from "../src/engine.ts";
import { httpRouter } from "../src/http.ts";
import { v } from "../src/values.ts";

const schema = defineSchema({
	notes: defineTable({ body: v.string(), channel: v.string(), n: v.optional(v.number()) })
		.searchIndex("search_body", { searchField: "body", filterFields: ["channel"] }),
	foods: defineTable({ name: v.string(), cuisine: v.string(), embedding: v.array(v.number()) })
		.vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 3, filterFields: ["cuisine"] }),
	log: defineTable({ text: v.string() }),
});
const { query, mutation, action, internalMutation, internalQuery, httpAction } = defineFunctions(schema);
const calls = { countLog: 0, secret: 0 };

const fns = {
	addNote: mutation({ args: { body: v.string(), channel: v.string() }, handler: (ctx, a) => ctx.db.insert("notes", a) }),
	editNote: mutation({ args: { id: v.id("notes"), body: v.string() }, handler: (ctx, a) => ctx.db.patch(a.id, { body: a.body }) }),
	dropNote: mutation({ args: { id: v.id("notes") }, handler: (ctx, a) => ctx.db.delete(a.id) }),
	search: query({ args: { q: v.string(), channel: v.optional(v.string()) }, handler: async (ctx, a) =>
		(await ctx.db.query("notes").withSearchIndex("search_body", (s) => (a.channel ? s.search("body", a.q).eq("channel", a.channel) : s.search("body", a.q))).take(10)).map((n) => n.body) }),
	searchPage: query({ args: { q: v.string(), cursor: v.union(v.string(), v.null()) }, handler: (ctx, a) =>
		ctx.db.query("notes").withSearchIndex("search_body", (s) => s.search("body", a.q)).paginate({ numItems: 2, cursor: a.cursor }) }),
	// Inserts, then searches in the same mutation: the new note must be found.
	addAndSearch: mutation({ handler: async (ctx) => {
		await ctx.db.insert("notes", { body: "zebra crossing", channel: "x" });
		return (await ctx.db.query("notes").withSearchIndex("search_body", (s) => s.search("body", "zebra")).collect()).map((n) => n.body);
	} }),
	addFood: mutation({ args: { name: v.string(), cuisine: v.string(), embedding: v.array(v.number()) }, handler: (ctx, a) => ctx.db.insert("foods", a) }),
	similar: action({ args: { vector: v.array(v.number()), cuisine: v.optional(v.string()), alt: v.optional(v.string()) }, handler: async (ctx, a) => {
		const hits = await ctx.vectorSearch("foods", "by_embedding", { vector: a.vector, limit: 2,
			filter: a.cuisine ? (q) => (a.alt ? q.or(q.eq("cuisine", a.cuisine!), q.eq("cuisine", a.alt)) : q.eq("cuisine", a.cuisine!)) : undefined });
		const names: string[] = [];
		for (const h of hits) names.push((await ctx.runQuery("getFood", { id: h._id })).name);
		return { names, scores: hits.map((h) => Math.round(h._score * 1000) / 1000) };
	} }),
	getFood: internalQuery({ args: { id: v.id("foods") }, handler: (ctx, a) => ctx.db.get(a.id) }),
	countLog: query({ handler: async (ctx) => { calls.countLog++; return { n: (await ctx.db.query("log").collect()).length, env: ctx.env.GREETING ?? null }; } }),
	secretCount: internalQuery({ handler: async (ctx) => { calls.secret++; return (await ctx.db.query("log").collect()).length; } }),
	addLog: mutation({ args: { text: v.string() }, handler: (ctx, a) => ctx.db.insert("log", a) }),
	write: internalMutation({ args: { text: v.string() }, handler: (ctx, a) => ctx.db.insert("log", a) }),
	logs: query({ handler: async (ctx) => (await ctx.db.query("log").collect()).map((l) => l.text) }),
	later: mutation({ args: { text: v.string(), ms: v.number(), fail: v.optional(v.boolean()) }, handler: async (ctx, a) => {
		const id = await ctx.scheduler.runAfter(a.ms, "write", { text: a.text });
		if (a.fail) throw new FunctionError("changed my mind");
		return id;
	} }),
	cancel: mutation({ args: { id: v.string() }, handler: (ctx, a) => ctx.scheduler.cancel(a.id as never) }),
	viaAction: action({ args: { text: v.string() }, handler: async (ctx, a) => { await ctx.runMutation("write", { text: a.text }); return ctx.runQuery("logs"); } }),
	useIntegration: action({ handler: async (ctx) => (await ctx.integrations.fetch("stripe", "/v1/charges", { method: "POST", headers: { "content-type": "text/plain" }, body: "x" })).text() }),
	boom: action({ handler: async () => { throw new FunctionError("boom"); } }),
	failing: internalMutation({ handler: async () => { throw new FunctionError("nope"); } }),
	envKey: query({ handler: (ctx) => ({ secret: ctx.env.API_KEY ?? null, admin: ctx.env.ADMIN_KEY ?? null }) }),
	storeText: action({ args: { text: v.string() }, handler: async (ctx, a) => {
		const id = await ctx.storage.store(new Blob([a.text], { type: "text/plain" }));
		const back = await ctx.storage.get(id);
		return { id, text: await back!.text(), url: await ctx.storage.getUrl(id), meta: await ctx.storage.getMetadata(id) };
	} }),
	removeFile: mutation({ args: { id: v.string(), fail: v.optional(v.boolean()) }, handler: async (ctx, a) => {
		await ctx.storage.delete(a.id as never);
		if (a.fail) throw new FunctionError("rolled back");
	} }),
	uploadUrl: mutation({ handler: (ctx) => ctx.storage.generateUploadUrl() }),
	fileUrl: query({ args: { id: v.string() }, handler: (ctx, a) => ctx.storage.getUrl(a.id as never) }),
	hook: httpAction(async (ctx, req) => {
		await ctx.runMutation("write", { text: await req.text() });
		return new Response("ok");
	}),
};

const memFiles = () => {
	const m = new Map<string, Blob>();
	const store: FileStore = {
		async put(k, b, type) { const blob = new Blob([b as Blob], { type: type ?? "" }); m.set(k, blob); return { size: blob.size }; },
		async get(k) { return m.get(k) ?? null; },
		async delete(k) { m.delete(k); },
	};
	return { m, store };
};

function make(opts: Partial<EngineOptions> = {}, db = new DatabaseSync(":memory:"), s: typeof schema = schema) {
	const sql: Sql = {
		exec: (q, ...b) => db.prepare(q).all(...(b as never[])) as Record<string, unknown>[],
		transaction(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
	};
	const clock = { now: 1_000_000 };
	const alarms: (number | null)[] = [];
	const e = new Engine(sql, s, fns, { now: () => clock.now, onSchedule: (at) => alarms.push(at), ...opts });
	e.setOrigin("https://p.example");
	return { e, db, clock, alarms };
}
const ADMIN = { identity: null, admin: true };
const ANONYMOUS_ACTION = { identity: null };
const tick = () => new Promise((r) => setTimeout(r, 0));

// ---- Actions and internal functions ----

test("actions reach data through runMutation and runQuery; internal functions are hidden from outside", async () => {
	const { e } = make();
	assert.deepEqual(await e.action("viaAction", { text: "hi" }), ["hi"]);
	await assert.rejects(e.mutation("write", { text: "x" }), /no function called "write"/);
	await assert.rejects(e.query("getFood", { id: "foods:1" }), /no function called/);
	await e.run("write", { text: "owner" }, ADMIN); // the owner can
	assert.deepEqual(await e.query("logs"), ["hi", "owner"]);
	await assert.rejects(e.query("viaAction", { text: "x" }), /is an action, not a query/);
});

// ---- Scheduler ----

test("a scheduled mutation is planned only if the scheduling mutation commits, then runs once when due", async () => {
	const { e, clock, alarms } = make();
	await assert.rejects(e.mutation("later", { text: "never", ms: 0, fail: true }), /changed my mind/);
	assert.equal(e.jobs().jobs.length, 0);
	await e.mutation("later", { text: "soon", ms: 5000 });
	assert.equal(alarms.at(-1), 1_005_000);
	await e.runDue();
	assert.deepEqual(await e.query("logs"), []); // not due yet
	clock.now += 5000;
	await e.runDue();
	await e.runDue(); // a second alarm must not run it again
	assert.deepEqual(await e.query("logs"), ["soon"]);
	assert.equal(e.jobs().jobs[0].state, "success");
	assert.equal(alarms.at(-1), null);
});

test("jobs can be cancelled; failures are recorded; actions can be scheduled", async () => {
	const { e, clock } = make();
	const id = await e.mutation("later", { text: "cancelled", ms: 10 });
	await e.mutation("cancel", { id });
	await e.action("viaAction", { text: "x" }); // warm
	const s = e.actionCtx(ADMIN).scheduler;
	await s.runAfter(0, "failing");
	await s.runAfter(0, "boom");
	clock.now += 100;
	await e.runDue();
	const states = Object.fromEntries(e.jobs().jobs.map((j) => [j.name, [j.state, j.error]]));
	assert.deepEqual(states.write, ["canceled", null]);
	assert.deepEqual(states.failing, ["failed", "nope"]);
	assert.deepEqual(states.boom, ["failed", "boom"]);
	await assert.rejects(s.runAfter(0, "nothing"), /no function called "nothing"/);
	await assert.rejects(s.runAfter(0, "write", { text: 3 } as never), /text/);
});

test("after a restart, an interrupted mutation job runs again and an interrupted action is marked failed", async () => {
	const { e, db } = make();
	const s = e.actionCtx(ADMIN).scheduler;
	await s.runAfter(0, "write", { text: "again" });
	await s.runAfter(0, "boom");
	db.exec("UPDATE _jobs SET state = 'inProgress'");
	const { e: e2, clock } = make({}, db);
	clock.now += 1;
	assert.deepEqual(Object.fromEntries(e2.jobs().jobs.map((j) => [j.name, j.state])), { write: "pending", boom: "failed" });
	await e2.runDue();
	assert.deepEqual(await e2.query("logs"), ["again"]);
});

// ---- Crons ----

test("cron expressions", () => {
	const at = (iso: string) => Date.parse(iso);
	const next = (expr: string, from: string) => new Date(nextRun({ cron: expr }, at(from))).toISOString();
	assert.equal(next("0 9 * * 1-5", "2026-12-11T09:00:00Z"), "2026-12-14T09:00:00.000Z"); // Friday 9:00 → Monday
	assert.equal(next("*/15 * * * *", "2026-12-10T10:07:30Z"), "2026-12-10T10:15:00.000Z");
	assert.equal(next("30 3 1 * *", "2026-12-10T00:00:00Z"), "2027-01-01T03:30:00.000Z");
	assert.equal(next("0 0 29 2 *", "2026-03-01T00:00:00Z"), "2028-02-29T00:00:00.000Z");
	assert.equal(next("0 12 13 * 5", "2026-12-10T00:00:00Z"), "2026-12-11T12:00:00.000Z"); // day 13 OR a Friday
	assert.equal(next("0 0 * * 7", "2026-12-10T00:00:00Z"), "2026-12-13T00:00:00.000Z"); // 7 = Sunday
	for (const bad of ["* * * *", "60 * * * *", "1-0 * * * *", "x * * * *"]) assert.throws(() => parseCron(bad));
	const c = cronJobs();
	c.daily("a", { hourUTC: 3, minuteUTC: 30 }, "write", { text: "d" });
	assert.throws(() => c.daily("a", { hourUTC: 3, minuteUTC: 30 }, "write"), /unique/);
	assert.throws(() => c.interval("b", { seconds: 0 }, "write"), /at least one second/);
});

test("crons run on schedule, plan their next run, and change with the code", async () => {
	const c = cronJobs();
	c.interval("tick", { minutes: 1 }, "write", { text: "tick" });
	const { e, db, clock } = make({ crons: c.jobs });
	assert.equal(e.jobs().jobs.filter((j) => j.state === "pending").length, 1);
	clock.now += 60_000;
	await e.runDue();
	clock.now += 60_000;
	await e.runDue();
	assert.deepEqual(await e.query("logs"), ["tick", "tick"]);
	// Same cron again (a restart): still one pending run. Changed cron: the old plan is replaced.
	make({ crons: c.jobs }, db);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM _jobs WHERE state = 'pending'").get()!.n, 1);
	const c2 = cronJobs();
	c2.interval("tick", { minutes: 5 }, "write", { text: "tick" });
	const { e: e3 } = make({ crons: c2.jobs }, db);
	const pending = e3.jobs().jobs.filter((j) => j.state === "pending");
	assert.equal(pending.length, 1);
	assert.equal(pending[0].at, 1_000_000 + 5 * 60_000);
	assert.throws(() => { const c3 = cronJobs(); c3.interval("x", { minutes: 1 }, "missing"); make({ crons: c3.jobs }); }, /no function called "missing"/);
});

// ---- Full-text search ----

test("full-text search: relevance, prefix on the last word, filters, edits and deletes", async () => {
	const { e } = make();
	const a = await e.mutation("addNote", { body: "Hello world, hello again", channel: "general" });
	await e.mutation("addNote", { body: "hello there", channel: "random" });
	await e.mutation("addNote", { body: "Goodbye", channel: "general" });
	assert.deepEqual(await e.query("search", { q: "hello" }), ["Hello world, hello again", "hello there"]);
	assert.deepEqual(await e.query("search", { q: "hello", channel: "random" }), ["hello there"]);
	assert.deepEqual(await e.query("search", { q: "goo" }), ["Goodbye"]); // prefix
	assert.deepEqual(await e.query("search", { q: "" }), []);
	await e.mutation("editNote", { id: a, body: "nothing here" });
	assert.deepEqual(await e.query("search", { q: "hello" }), ["hello there"]);
	await e.mutation("dropNote", { id: a });
	assert.deepEqual(await e.query("search", { q: "nothing" }), []);
	assert.deepEqual(await e.mutation("addAndSearch"), ["zebra crossing"]);
	assert.deepEqual(await e.query("search", { q: "zebra" }), ["zebra crossing"]);
});

test("search results are live and paginate", async () => {
	const { e } = make();
	const seen: unknown[] = [];
	e.subscribe("search", { q: "cat" }, (r) => seen.push("value" in r ? r.value : r.error));
	await tick();
	for (const b of ["cat one", "cat two", "cat three", "dog"]) await e.mutation("addNote", { body: b, channel: "c" });
	assert.deepEqual(seen.at(-1), ["cat one", "cat two", "cat three"]);
	const got: string[] = [];
	let cursor: string | null = null;
	for (let i = 0; i < 5; i++) {
		const p = (await e.query("searchPage", { q: "cat", cursor })) as { page: { body: string }[]; isDone: boolean; continueCursor: string };
		got.push(...p.page.map((n) => n.body));
		cursor = p.continueCursor;
		if (p.isDone) break;
	}
	assert.deepEqual(got.sort(), ["cat one", "cat three", "cat two"]);
});

test("a search index added to a table with documents is filled from them; removing it drops it", async () => {
	const plain = defineSchema({ ...schema, notes: defineTable({ body: v.string(), channel: v.string(), n: v.optional(v.number()) }) });
	const db = new DatabaseSync(":memory:");
	const { e } = make({}, db, plain as typeof schema);
	await e.mutation("addNote", { body: "old note", channel: "c" });
	const { e: e2 } = make({}, db);
	assert.deepEqual(await e2.query("search", { q: "old" }), ["old note"]);
	make({}, db, plain as typeof schema);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '_fts_notes%'").get()!.n, 0);
});

// ---- Vector search ----

test("vector search: nearest first, filters, and wrong sizes refused", async () => {
	const { e } = make();
	await e.mutation("addFood", { name: "croissant", cuisine: "french", embedding: [1, 0, 0] });
	await e.mutation("addFood", { name: "baguette", cuisine: "french", embedding: [0.9, 0.1, 0] });
	await e.mutation("addFood", { name: "dosa", cuisine: "indian", embedding: [0, 1, 0] });
	await e.mutation("addFood", { name: "sushi", cuisine: "japanese", embedding: [0, 0, 1] });
	assert.deepEqual(await e.action("similar", { vector: [1, 0.05, 0] }), { names: ["croissant", "baguette"], scores: [0.999, 0.998] });
	assert.deepEqual((await e.action("similar", { vector: [0, 0, 1], cuisine: "indian" }) as { names: string[] }).names, ["dosa"]);
	assert.deepEqual((await e.action("similar", { vector: [0, 0, 1], cuisine: "indian", alt: "japanese" }) as { names: string[] }).names, ["sushi", "dosa"]);
	await assert.rejects(e.mutation("addFood", { name: "x", cuisine: "y", embedding: [1, 2] }), /embedding .* must be a list of 3 numbers/);
	await assert.rejects(e.action("similar", { vector: [1, 2] }), /must be a list of 3 numbers/);
	await assert.rejects(e.action("similar", { vector: [0, 0, 0] }), /all zeros/);
});

// ---- Files ----

test("files: store, read, link, delete (after commit only), and signed uploads", async () => {
	const { m, store } = memFiles();
	const { e, clock } = make({ files: store });
	const r = (await e.action("storeText", { text: "hello file" })) as { id: string; text: string; url: string; meta: { size: number; contentType: string } };
	assert.equal(r.text, "hello file");
	assert.equal(r.url, `https://p.example/api/storage/${encodeURIComponent(r.id)}`);
	assert.deepEqual([r.meta.size, r.meta.contentType], [10, "text/plain"]);
	await assert.rejects(e.mutation("removeFile", { id: r.id, fail: true }), /rolled back/);
	assert.equal(m.size, 1);
	assert.ok(await e.query("fileUrl", { id: r.id }));
	await e.mutation("removeFile", { id: r.id });
	assert.equal(m.size, 0);
	assert.equal(await e.query("fileUrl", { id: r.id }), null);

	const url = new URL((await e.mutation("uploadUrl")) as string);
	const id = await e.upload(url.searchParams.get("token"), new Blob(["abc"]), "text/csv");
	assert.equal(e.fileMeta(id)?.contentType, "text/csv");
	await assert.rejects(e.upload(url.searchParams.get("token")!.replace(/.$/, "x"), new Blob(["x"]), null), /expired or isn't valid/);
	clock.now += 3_600_001;
	await assert.rejects(e.upload(url.searchParams.get("token"), new Blob(["x"]), null), /expired/);
	const { e: off } = make();
	await assert.rejects(off.action("storeText", { text: "x" }), /File storage is off/);
});

// ---- Environment, logs, HTTP ----

test("environment variables: from the worker and the dashboard; ADMIN_KEY never reaches functions", async () => {
	const { e } = make({ env: { API_KEY: "from-worker", ADMIN_KEY: "secret" } });
	assert.deepEqual(await e.query("envKey"), { secret: "from-worker", admin: null });
	e.setEnv({ API_KEY: "from-dashboard" });
	assert.deepEqual(await e.query("envKey"), { secret: "from-dashboard", admin: null });
	assert.throws(() => e.setEnv({ ADMIN_KEY: "x" }), /not ADMIN_KEY/);
	assert.throws(() => e.setEnv({ "bad name": "x" }), /usable name/);
	assert.deepEqual(e.envInfo().fromWorker, ["API_KEY"]);
});

test("logs record each run, with errors, and keep all but successful queries across restarts", async () => {
	const { e, db } = make();
	await e.action("viaAction", { text: "x" });
	await assert.rejects(e.action("boom"));
	const [last] = e.logs();
	assert.deepEqual([last.name, last.kind, last.error], ["boom", "action", "boom"]);
	assert.ok(e.logs().some((l) => l.name === "write" && l.kind === "mutation"));
	assert.ok(e.logs().some((l) => l.name === "logs" && l.kind === "query"));
	// After a restart, everything but successful queries is still there.
	const { e: e2 } = make({}, db);
	assert.ok(e2.logs().some((l) => l.name === "boom") && !e2.logs().some((l) => l.kind === "query"));
});

test("HTTP routes: lookup, reserved paths, and handlers that write", async () => {
	const http = httpRouter();
	http.route({ path: "/hook", method: "POST", handler: fns.hook });
	http.route({ pathPrefix: "/files/", method: "GET", handler: fns.hook });
	assert.equal(http.lookup("/hook", "POST")?.path, "/hook");
	assert.equal(http.lookup("/files/a/b", "GET")?.pathPrefix, "/files/");
	assert.equal(http.lookup("/hook", "GET"), undefined);
	assert.throws(() => http.route({ path: "/api/x", method: "GET", handler: fns.hook }), /used by the project/);
	assert.throws(() => http.route({ path: "/hook", method: "POST", handler: fns.hook }), /twice/);
	assert.throws(() => http.route({ path: "/q", method: "GET", handler: fns.logs as never }), /httpAction/);
	const { e } = make();
	const res = await e.http("/hook", fns.hook, new Request("https://p.example/hook", { method: "POST", body: "from a webhook" }), { identity: null });
	assert.equal(await res.text(), "ok");
	assert.deepEqual(await e.query("logs"), ["from a webhook"]);
});

test("onChange: each commit reports the tables it changed; a failed mutation reports only its log", async () => {
	const seen: string[][] = [];
	const { e } = make({ onChange: (t) => seen.push(t) });
	await e.mutation("addNote", { body: "hi", channel: "a" });
	assert.ok(seen.some((t) => t.includes("notes")), "the insert is reported");
	seen.length = 0;
	await assert.rejects(e.mutation("failing", {}, { identity: null, admin: true }));
	assert.deepEqual(seen, [["_logs"]], "nothing committed, only the run's log");
	seen.length = 0;
	await e.query("search", { q: "hi" });
	assert.deepEqual(seen, [], "a successful query changes nothing");
});

test("query cache: reused until a commit touches a table it read; per caller; internal results stay internal", async () => {
	const { e } = make();
	calls.countLog = 0;
	const first = (await e.query("countLog")) as { n: number };
	first.n = 99; // a caller changing its copy must not change the next answer
	assert.deepEqual(await e.query("countLog"), { n: 0, env: null });
	assert.equal(calls.countLog, 1, "second call served from the cache");
	await e.mutation("addNote", { body: "x", channel: "a" });
	await e.query("countLog");
	assert.equal(calls.countLog, 1, "a write to another table keeps it");
	await e.mutation("addLog", { text: "hi" });
	assert.deepEqual(await e.query("countLog"), { n: 1, env: null });
	assert.equal(calls.countLog, 2, "a write to a table it read runs it again");
	await e.query("countLog", {}, { identity: { tokenIdentifier: "u1" } as never });
	assert.equal(calls.countLog, 3, "another caller gets their own answer");
	e.setEnv({ GREETING: "hello" });
	assert.deepEqual(await e.query("countLog"), { n: 1, env: "hello" }, "env changes clear the cache");
	calls.secret = 0;
	assert.equal(await e.query("secretCount", {}, ANONYMOUS_ACTION, true), 1);
	await assert.rejects(e.query("secretCount"), /no function|internal/i, "cached internal result is not served outside");
	assert.equal(calls.secret, 1);
});

test("ctx.integrations.fetch hands the call to the platform, and says so when there is none", async () => {
	const seen: unknown[][] = [];
	const { e } = make({ integrations: async (...a) => { seen.push(a); return new Response("ok"); } });
	assert.equal(await e.action("useIntegration", {}, { identity: null, admin: true }), "ok");
	assert.deepEqual(seen, [["stripe", "/v1/charges", { method: "POST", headers: [["content-type", "text/plain"]], body: "x" }]]);
	await assert.rejects(make().e.action("useIntegration", {}, { identity: null, admin: true }), /only works on a deployed/);
});
