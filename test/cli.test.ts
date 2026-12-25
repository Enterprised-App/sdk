import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const BIN = resolve(import.meta.dirname, "../bin/enterprised.ts");
const NODE_MODULES = resolve(import.meta.dirname, "../node_modules");
/** A fresh project folder with no stored login; stdin is closed (not a terminal) and CI is set. */
function project() {
	const cwd = mkdtempSync(join(tmpdir(), "enterprised-cli-"));
	symlinkSync(NODE_MODULES, join(cwd, "node_modules"));
	const env = { ...process.env, CI: "1", ENTERPRISED_CONFIG_DIR: join(cwd, "cfg"), ENTERPRISED_URL: "http://127.0.0.1:9", ENTERPRISED_TOKEN: "" };
	const run = (...args: string[]) => {
		const r = spawnSync("node", [BIN, ...args], { cwd, env, encoding: "utf8", input: "", timeout: 60_000 });
		return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout.trim().split("\n").at(-1)!) };
	};
	return { cwd, env, run };
}

test("an unknown command exits 2 with a JSON error", () => {
	const r = project().run("bogus", "--json");
	assert.equal(r.code, 2);
	const e = r.json();
	assert.deepEqual([e.ok, e.code, e.reason], [false, 2, "usage"]);
	assert.ok(e.error && e.fix);
});

test("create and deploy without a token exit 4 and never wait for input", () => {
	const p = project();
	const create = p.run("create", "x", "--json");
	assert.equal(create.code, 4);
	assert.equal(create.json().reason, "not_logged_in");
	p.run("init");
	const deploy = p.run("deploy", "x", "--json");
	assert.equal(deploy.code, 4);
	assert.match(deploy.json().fix, /login|ENTERPRISED_TOKEN/);
});

test("a stored account token in the config file counts as logged in", () => {
	const p = project();
	p.run("init");
	const dir = join(p.cwd, "cfg");
	spawnSync("mkdir", ["-p", dir]);
	writeFileSync(join(dir, "config.json"), JSON.stringify({ account: { token: "secret-token", server: "http://127.0.0.1:9" } }));
	const r = p.run("doctor", "--json");
	const token = r.json().checks.find((c: { name: string }) => c.name === "token");
	assert.equal(token.status, "ok");
	assert.ok(!r.out.includes("secret-token"), "the token is never printed");
});

test("missing name is a usage error (exit 2)", () => {
	assert.equal(project().run("create", "--json").code, 2);
});

test("init writes AGENTS.md and CLAUDE.md, and never overwrites without --force", () => {
	const p = project();
	const first = p.run("init", "--json").json();
	assert.ok(first.written.includes("AGENTS.md") && first.written.includes("CLAUDE.md"));
	assert.equal(readFileSync(join(p.cwd, "AGENTS.md"), "utf8"), readFileSync(join(p.cwd, "CLAUDE.md"), "utf8"));
	writeFileSync(join(p.cwd, "AGENTS.md"), "mine");
	writeFileSync(join(p.cwd, "enterprised/functions.ts"), "// mine");
	const keyBefore = readFileSync(join(p.cwd, "enterprised/.dev.vars"), "utf8");
	const second = p.run("init", "--json").json();
	assert.deepEqual(second.written, []);
	assert.equal(readFileSync(join(p.cwd, "AGENTS.md"), "utf8"), "mine");
	assert.equal(readFileSync(join(p.cwd, "enterprised/functions.ts"), "utf8"), "// mine");
	const forced = p.run("init", "--force", "--json").json();
	assert.ok(forced.written.includes("AGENTS.md"));
	assert.notEqual(readFileSync(join(p.cwd, "AGENTS.md"), "utf8"), "mine");
	assert.equal(readFileSync(join(p.cwd, "enterprised/.dev.vars"), "utf8"), keyBefore, "the admin key is kept even with --force");
});

test("doctor on a folder with no project says how to fix it", () => {
	const r = project().run("doctor", "--json");
	assert.equal(r.code, 1);
	const e = r.json();
	assert.equal(e.ok, false);
	assert.equal(e.checks.find((c: { name: string }) => c.name === "project").status, "fail");
	assert.match(e.fix, /init/);
});

test("doctor reports type errors in a broken project, and deploy refuses unless --force", () => {
	const p = project();
	p.run("init");
	writeFileSync(join(p.cwd, "enterprised/functions.ts"), `export const x: number = "not a number";\n`);
	const d = p.run("doctor", "--json");
	assert.equal(d.code, 1);
	const tc = d.json().checks.find((c: { name: string }) => c.name === "typecheck");
	assert.equal(tc.status, "fail");
	assert.match(tc.message, /TS2322/);
	const env = { ...p.env, ENTERPRISED_TOKEN: "t" };
	const r = spawnSync("node", [BIN, "deploy", "x", "--json"], { cwd: p.cwd, env, encoding: "utf8", input: "" });
	assert.equal(r.status, 1);
	assert.equal(JSON.parse(r.stdout).reason, "type_errors");
	// --force gets past the check (it then fails at the unreachable server, not on types)
	const forced = spawnSync("node", [BIN, "deploy", "x", "--force", "--json"], { cwd: p.cwd, env, encoding: "utf8", input: "" });
	assert.notEqual(JSON.parse(forced.stdout.trim().split("\n").at(-1)!).reason, "type_errors");
});

test("a freshly initialised project passes the project and typecheck checks", () => {
	const p = project();
	p.run("init");
	const checks = p.run("doctor", "--json").json().checks as { name: string; status: string }[];
	assert.equal(checks.find((c) => c.name === "project")!.status, "ok");
	// the template imports enterprised-sdk, which only resolves once it is installed/built
	if (existsSync(join(NODE_MODULES, "enterprised-sdk/dist/src/index.d.ts"))) assert.equal(checks.find((c) => c.name === "typecheck")!.status, "ok");
});

test("test-call with no dev server exits 1 and says how to start it", () => {
	const r = project().run("test-call", "listTasks", "{}", "--url", "http://127.0.0.1:9", "--json");
	assert.equal(r.code, 1);
	assert.equal(r.json().reason, "dev_not_running");
});
