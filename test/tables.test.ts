// Tables defined as data: how a no-code project (or an agent over MCP) builds its backend.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Engine, type Sql } from "../src/engine.ts";

function sqlite(): Sql {
	const db = new DatabaseSync(":memory:");
	return {
		exec: (q, ...b) => db.prepare(q).all(...(b as never[])) as Record<string, unknown>[],
		transaction(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
	};
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("define a table, write to it, read it live", async () => {
	const sql = sqlite();
	const e = new Engine(sql, {}, {});
	await e.defineTable("leads", { name: { type: "string" }, phone: { type: "string", optional: true }, budget: { type: "number" } });
	const seen: unknown[] = [];
	e.subscribe("_list", { table: "leads" }, (r) => seen.push(r));
	await tick();
	await e.adminWrite((db) => db.insert("leads" as never, { name: "Asha", budget: 50000 } as never));
	assert.equal(seen.length, 2);
	await assert.rejects(e.adminWrite((db) => db.insert("leads" as never, { name: "x", budget: "lots" } as never)), /budget must be a number/);
	// Tables survive a restart: a new engine on the same storage sees them.
	const again = new Engine(sql, {}, {});
	assert.equal(((await again.query("_list", { table: "leads" })) as unknown[]).length, 1);
	assert.deepEqual(again.tableSpecs().map((t) => t.name), ["leads"]);
});

test("a change that would break existing documents is refused", async () => {
	const e = new Engine(sqlite(), {}, {});
	await e.defineTable("notes", { text: { type: "string" } });
	await e.adminWrite((db) => db.insert("notes" as never, { text: "hi" } as never));
	await assert.rejects(e.defineTable("notes", { text: { type: "string" }, pinned: { type: "boolean" } }), /would not fit: pinned must be true or false/);
	await e.defineTable("notes", { text: { type: "string" }, pinned: { type: "boolean", optional: true } });
	await assert.rejects(e.defineTable("notes", { text: { type: "number" } }), /would not fit/);
});

test("bad specs and names are refused; only empty tables can be dropped", async () => {
	const e = new Engine(sqlite(), {}, {});
	await assert.rejects(e.defineTable("Bad Name", {}), /Table names/);
	await assert.rejects(e.defineTable("t", { x: { type: "date" } }), /type must be one of/);
	await assert.rejects(e.defineTable("t", { owner: { type: "id" } }), /needs the table/);
	await e.defineTable("t", { x: { type: "string" } });
	await e.adminWrite((db) => db.insert("t" as never, { x: "a" } as never));
	await assert.rejects(e.dropTable("t"), /still has documents/);
	const [doc] = e.documents("t");
	await e.adminWrite((db) => db.delete(doc._id as never));
	await e.dropTable("t");
	assert.equal(e.tableSpecs().length, 0);
});
