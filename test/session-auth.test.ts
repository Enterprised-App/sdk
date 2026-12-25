import assert from "node:assert/strict";
import { test } from "node:test";
import { EnterprisedClient } from "../src/client.ts";
import { FunctionError } from "../src/engine.ts";
import { callerFor } from "../src/auth.ts";

const TOKEN = `ps_${"a".repeat(64)}`;
const ident = { subject: "u1", issuer: "https://app/p/x/auth", tokenIdentifier: "https://app/p/x/auth|u1", email: "a@x.in" };

test("callerFor: a built-in session token is resolved by the AUTH binding, with the same identity shape as OIDC", async () => {
	const engine = { setting: () => [] } as never;
	const session = { identify: async (t: string) => (t === TOKEN ? ident : null) };
	assert.deepEqual((await callerFor(TOKEN, engine, [], session)).identity, ident);
	await assert.rejects(callerFor(`ps_${"b".repeat(64)}`, engine, [], session), FunctionError); // ended or unknown
	assert.equal((await callerFor(null, engine, [], session)).identity, null);
	await assert.rejects(callerFor(TOKEN, engine, []), /no sign-in provider/); // no AUTH binding: it is not a JWT either
});

test("db.auth: request, verify, token sent with calls, user, sign out", async () => {
	const calls: { url: string; auth?: string; body?: unknown }[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
		const h = new Headers(init.headers);
		calls.push({ url, auth: h.get("authorization") ?? undefined, body: init.body ? JSON.parse(String(init.body)) : undefined });
		if (url.endsWith("/auth/verify")) return Response.json({ token: TOKEN, expiresAt: 9, user: { id: "u1", email: "a@x.in" } });
		if (url.endsWith("/auth/me")) return h.get("authorization") === `Bearer ${TOKEN}` ? Response.json({ id: "u1", email: "a@x.in" }) : Response.json({ error: "no" }, { status: 401 });
		if (url.endsWith("/auth/request") || url.endsWith("/auth/signout")) return Response.json({ ok: true });
		return Response.json({ value: 1 });
	}) as typeof fetch;
	try {
		let kept: string | null = null;
		const db = new EnterprisedClient<{}>("https://app/p/x/", { storage: { get: () => kept, set: (t) => void (kept = t) } });
		assert.equal(await db.auth.user(), null);
		await db.auth.requestCode("a@x.in");
		assert.deepEqual(await db.auth.verifyCode("a@x.in", "123456"), { id: "u1", email: "a@x.in" });
		assert.equal(kept, TOKEN);
		await (db as any).query("anything");
		assert.equal(calls.at(-1)!.auth, `Bearer ${TOKEN}`);
		assert.deepEqual(await db.auth.user(), { id: "u1", email: "a@x.in" });
		await db.auth.signOut();
		assert.equal(kept, null);
		assert.equal(calls.at(-1)!.url, "https://app/p/x/auth/signout");
		assert.equal(calls.at(-1)!.auth, `Bearer ${TOKEN}`);
		await (db as any).query("anything");
		assert.equal(calls.at(-1)!.auth, undefined);
		// A session the server ended is dropped on the next check.
		kept = `ps_${"c".repeat(64)}`;
		assert.equal(await db.auth.user(), null);
		assert.equal(kept, null);
		// setAuth (an outside provider) still wins.
		db.setAuth(() => "jwt.a.b");
		await (db as any).query("anything");
		assert.equal(calls.at(-1)!.auth, "Bearer jwt.a.b");
	} finally { globalThis.fetch = real; }
});
