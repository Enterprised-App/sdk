// The relay's logic against a fake project: shared subscriptions, consistency with `after`, reconnects and sign-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RelayCore } from "../src/relay.ts";

type Sent = Record<string, any>;
function setup(linger = 20) {
	const core = new RelayCore(Date.now, linger);
	const sent: Sent[] = [];
	core.up((m) => sent.push(m as Sent));
	return { core, sent };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("relay: one upstream subscription per (user, query, args), shared by every viewer", async () => {
	const { core, sent } = setup();
	const a: unknown[] = [], b: unknown[] = [];
	const stopA = core.subscribe("", null, "list", { n: 1 }, (r) => a.push(r));
	const stopB = core.subscribe("", null, "list", { n: 1 }, (r) => b.push(r));
	core.subscribe("user1", "tok", "list", { n: 1 }, () => {});
	assert.equal(sent.filter((m) => m.type === "sub").length, 2, "same query, different user: its own subscription");
	const key = sent[0].key;
	core.receive({ type: "result", key, value: [1] });
	assert.deepEqual(a, [{ value: [1] }]);
	assert.deepEqual(b, [{ value: [1] }]);
	// A late viewer gets the current result at once.
	const c: unknown[] = [];
	core.subscribe("", null, "list", { n: 1 }, (r) => c.push(r))();
	assert.deepEqual(c, [{ value: [1] }]);
	stopA(); stopB();
	await tick(40);
	assert.ok(sent.some((m) => m.type === "unsub" && m.key === key), "unsubscribed after nobody watched for the linger time");
});

test("relay: a re-watched query within the linger time is not resubscribed", async () => {
	const { core, sent } = setup(50);
	core.subscribe("", null, "q", {}, () => {})();
	core.subscribe("", null, "q", {}, () => {});
	await tick(80);
	assert.equal(sent.filter((m) => m.type === "unsub").length, 0);
	assert.equal(sent.filter((m) => m.type === "sub").length, 1);
});

test("relay: one-off queries wait for the caller's last commit, else hand over to the project", async () => {
	const { core, sent } = setup(300);
	core.receive({ type: "seq", seq: 5 });
	const p = core.once("", null, "count", {}, 7, 200);
	await tick(5);
	assert.equal(sent.filter((m) => m.type === "sub").length, 0, "doesn't subscribe before it has caught up");
	core.receive({ type: "seq", seq: 7 });
	await tick(5);
	const key = sent.find((m) => m.type === "sub")!.key;
	core.receive({ type: "result", key, value: 3 });
	assert.deepEqual(await p, { value: 3 });
	// Never catches up: null, so the caller asks the project.
	assert.equal(await core.once("", null, "count", {}, 99, 30), null);
	// Already caught up and holding a result: answered from memory.
	assert.deepEqual(await core.once("", null, "count", {}, 7, 30), { value: 3 });
});

test("relay: losing the project clears results and fails calls; reconnecting resubscribes", async () => {
	const { core, sent } = setup();
	const got: unknown[] = [];
	core.subscribe("", null, "q", {}, (r) => got.push(r));
	core.receive({ type: "result", key: sent[0].key, value: 1 });
	const call = core.call("mutation", "add", {}, null);
	core.down();
	await assert.rejects(call, /lost/);
	assert.equal(await core.once("", null, "q", {}, 0, 10), null, "no answers while disconnected");
	const again: Sent[] = [];
	core.up((m) => again.push(m as Sent));
	assert.deepEqual(again.map((m) => m.type), ["sub"]);
});

test("relay: calls and sign-ins are answered by id; a mutation's seq moves the relay forward", async () => {
	const { core, sent } = setup();
	const call = core.call("mutation", "add", { x: 1 }, "tok");
	const m = sent.at(-1)!;
	assert.equal(m.type, "call");
	core.receive({ type: "done", id: m.id, value: "id1", seq: 12 });
	assert.equal(await call, "id1");
	assert.equal(core.seen, 12);
	const bad = core.call("mutation", "add", {}, null);
	core.receive({ type: "done", id: sent.at(-1)!.id, error: "Not allowed" });
	await assert.rejects(bad, /Not allowed/);

	const who = core.identify("tok");
	assert.equal(core.identify("tok"), who, "a token is checked once and remembered");
	core.receive({ type: "authed", id: sent.at(-1)!.id, ok: true, identity: "issuer|u1" });
	assert.deepEqual(await who, { ok: true, identity: "issuer|u1" });
	const no = core.identify("bad");
	core.receive({ type: "authed", id: sent.at(-1)!.id, ok: false, error: "Token expired" });
	assert.deepEqual(await no, { ok: false, error: "Token expired" });
	assert.notEqual(core.identify("bad"), no, "a refused token is checked again next time");
	assert.deepEqual(await core.identify(null), { ok: true, identity: "" });
});
