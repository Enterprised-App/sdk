// enterprised login / whoami / logout against a fake app server.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountToken, runAuth } from "../bin/login.ts";

const TOKEN = `ent_${"a".repeat(64)}`;

async function app(polls: string[]) {
	const server = createServer((req, res) => {
		const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
		if (req.url === "/oauth/device") return send(200, { deviceCode: "d", userCode: "ABCD-2345", verificationUriComplete: "http://x/cli/authorize?code=ABCD-2345", expiresIn: 30, interval: 0.01 });
		if (req.url === "/oauth/device/token") { const p = polls.shift() ?? "ok"; return p === "ok" ? send(200, { token: TOKEN, access: "full" }) : send(400, { error: p }); }
		if (req.url === "/api/whoami") return req.headers.authorization === `Bearer ${TOKEN}` ? send(200, { email: "me@x.in", tokenName: "CLI: box", access: "full" }) : send(401, { error: "no" });
		send(404, {});
	});
	await new Promise<void>((r) => server.listen(0, r));
	return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}
async function run(cmd: "login" | "whoami" | "logout", argv: string[] = []) {
	let out = "";
	const code = await runAuth(cmd, argv, (s) => (out += s));
	return { code, out };
}

test("login stores the token next to the store keys, whoami reads it, logout removes only it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ent-"));
	Object.assign(process.env, { ENTERPRISED_CONFIG_DIR: dir, ENTERPRISED_POLL_MS: "5" });
	delete process.env.ENTERPRISED_TOKEN; delete process.env.ENTERPRISED_URL;
	writeFileSync(join(dir, "config.json"), JSON.stringify({ stores: { shop: { key: "sk_x" } }, default: "shop" }));
	const { url, close } = await app(["authorization_pending", "ok"]);
	try {
		assert.equal((await run("whoami", ["--server", url, "--json"])).code, 4, "not signed in is exit 4");
		assert.deepEqual(JSON.parse((await run("whoami", ["--server", url, "--json"])).out), { ok: false, error: "Not signed in. Run `enterprised login`, or set ENTERPRISED_TOKEN.", code: 4 });

		const r = await run("login", ["--server", url, "--no-browser", "--json"]);
		assert.equal(r.code, 0);
		assert.deepEqual(JSON.parse(r.out), { ok: true, server: url, email: "me@x.in", access: "full" });
		const file = join(dir, "config.json");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		const cfg = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(cfg.account.token, TOKEN);
		assert.equal(cfg.stores.shop.key, "sk_x", "store keys untouched");
		assert.equal(cfg.default, "shop");

		process.env.ENTERPRISED_URL = url;
		assert.equal(accountToken(url), TOKEN);
		assert.equal(accountToken("https://other.example"), null, "a token is only sent to the server it came from");
		assert.deepEqual(JSON.parse((await run("whoami", ["--json"])).out), { ok: true, server: url, email: "me@x.in", tokenName: "CLI: box", access: "full" });
		process.env.ENTERPRISED_TOKEN = "ent_bad";
		assert.equal((await run("whoami", ["--json"])).code, 4, "an invalid token is exit 4");
		assert.equal(accountToken(url), "ent_bad", "the env var wins");
		delete process.env.ENTERPRISED_TOKEN;

		const out = await run("logout");
		assert.match(out.out, /Signed out\..*Settings/);
		const after = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(after.account, undefined);
		assert.equal(after.stores.shop.key, "sk_x");
		assert.equal(accountToken(url), null);
	} finally { close(); }
});

test("login: cancelled, expired and bad flags", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ent-"));
	Object.assign(process.env, { ENTERPRISED_CONFIG_DIR: dir, ENTERPRISED_POLL_MS: "5" });
	delete process.env.ENTERPRISED_URL;
	const { url, close } = await app(["access_denied"]);
	try {
		assert.equal((await run("login", ["--server", url, "--no-browser"])).code, 1);
		assert.equal((await run("login", ["--nope"])).code, 2);
		assert.throws(() => readFileSync(join(dir, "config.json")), "nothing stored after a cancel");
	} finally { close(); }
});

test("login --start prints the link and returns at once; --wait finishes it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ent-"));
	Object.assign(process.env, { ENTERPRISED_CONFIG_DIR: dir, ENTERPRISED_POLL_MS: "5" });
	delete process.env.ENTERPRISED_TOKEN; delete process.env.ENTERPRISED_URL;
	const { url, close } = await app(["authorization_pending", "ok"]);
	try {
		assert.equal((await run("login", ["--server", url, "--wait"])).code, 1, "--wait with nothing started");
		const s = await run("login", ["--server", url, "--start", "--json"]);
		const o = JSON.parse(s.out);
		assert.equal(s.code, 0);
		assert.deepEqual([o.ok, o.pending, o.url, o.code], [true, true, "http://x/cli/authorize?code=ABCD-2345", "ABCD-2345"]);
		assert.equal(accountToken(url), null, "not signed in until it is approved");
		const w = await run("login", ["--server", url, "--wait", "--json"]);
		assert.equal(w.code, 0);
		assert.equal(JSON.parse(w.out).email, "me@x.in");
		assert.equal(accountToken(url), TOKEN);
		assert.equal(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).pending, undefined, "the waiting login is cleared");
		const text = (await run("login", ["--server", url, "--start"])).out;
		assert.match(text, /Send this to the user right now/);
	} finally { close(); }
});
