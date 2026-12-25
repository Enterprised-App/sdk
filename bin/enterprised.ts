#!/usr/bin/env node
// enterprised: the developer CLI.
//   enterprised init                 add an enterprised/ folder (schema, functions, worker) to this app
//     --template social              a working social app instead: profiles, posts, follows, likes, comments, notifications, photos, and a web app
//   enterprised dev                  run it locally (wrangler dev), admin panel at http://localhost:8787/admin
//   enterprised create <name>        create a project on Enterprised and print its URLs
//   enterprised deploy <project>     bundle enterprised/ and run it on Enterprised's compute
//     --site <folder>                 also publish a built frontend (dist, build…) at the project's site address
//     --spa                           a single-page app: unknown paths get index.html
//   enterprised login | whoami | logout   sign in in the browser (--no-browser, --read, --json), see who you are, sign out
// create and deploy use the token from `login`, or ENTERPRISED_TOKEN (create one at https://app.enterprised.app/agent).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { NOT_SIGNED_IN, accountToken, fail, runAuth } from "./login.ts";
import { initTemplate } from "./templates.ts";

const APP = (process.env.ENTERPRISED_URL ?? "https://app.enterprised.app").replace(/\/$/, "");
const DIR = "enterprised";
const [, , cmd, arg, ...rest] = process.argv;
const flag = (name: string) => rest.indexOf(name) >= 0 ? rest[rest.indexOf(name) + 1] ?? "" : undefined;
/** One ES module for the Workers runtime; cloudflare:* stays an import the runtime provides. */
export const ESBUILD = ["--bundle", "--format=esm", "--platform=neutral", "--target=es2022", "--main-fields=module,main", "--conditions=workerd,worker,import", "--external:cloudflare:*", "--log-level=warning"];

function die(message: string): never {
	console.error(`enterprised: ${message}`);
	process.exit(1);
	throw new Error(message); // not reached
}

async function call(path: string, body: unknown) {
	const token = accountToken(APP) ?? fail(NOT_SIGNED_IN, 4);
	const res = await fetch(`${APP}/api/projects${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
	const out = (await res.json().catch(() => ({ error: `The server answered ${res.status}` }))) as Record<string, unknown>;
	if (!res.ok) die(String(out.error ?? res.status));
	return out;
}

const files: Record<string, string> = {
	"schema.ts": `import { defineSchema, defineTable, v } from "enterprised-sdk";

export default defineSchema({
	tasks: defineTable({ text: v.string(), done: v.boolean() }),
});
`,
	"functions.ts": `import { defineFunctions, v } from "enterprised-sdk";
import schema from "./schema";

const { query, mutation } = defineFunctions(schema);

export const listTasks = query({ handler: (ctx) => ctx.db.query("tasks").order("desc").collect() });

export const addTask = mutation({
	args: { text: v.string() },
	handler: (ctx, { text }) => ctx.db.insert("tasks", { text, done: false }),
});
`,
	"worker.ts": `import { createProject } from "enterprised-sdk/server";
import * as functions from "./functions";
import schema from "./schema";

const { Project, Relay, worker } = createProject({ schema, functions });
export { Project, Relay };
export default worker;
`,
	"wrangler.jsonc": `// For \`enterprised dev\` and bundling. On Enterprised the same bindings are set for you.
{
	"name": "my-enterprised-project",
	"main": "worker.ts",
	"compatibility_date": "2026-12-01",
	"durable_objects": { "bindings": [{ "name": "PROJECT", "class_name": "Project" }, { "name": "RELAY", "class_name": "Relay" }] },
	"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Project"] }, { "tag": "v2", "new_sqlite_classes": ["Relay"] }]
	// Relays (a read tier in each Cloudflare location, for many viewers): createProject({ ..., relays: true }) or "vars": { "RELAYS": "on" }
	// File storage (ctx.storage): add an R2 bucket bound as FILES, e.g.
	// "r2_buckets": [{ "binding": "FILES", "bucket_name": "my-project-files" }]
	// Your frontend on the same host (deploy it with --site): after your build, serve its folder here, e.g.
	// "assets": { "directory": "../dist", "binding": "ASSETS", "run_worker_first": true, "not_found_handling": "single-page-application" }
}
`,
};

const tpl = process.argv.indexOf("--template");
const template = tpl > 0 ? process.argv[tpl + 1] ?? "" : "basic";
if (cmd === "login" || cmd === "whoami" || cmd === "logout") {
	process.exit(await runAuth(cmd, process.argv.slice(3)));
} else if (cmd === "init" && template !== "basic") {
	if (existsSync(DIR)) die(`${DIR}/ already exists`);
	try { console.log(initTemplate(template).join("\n")); } catch (e) { die((e as Error).message); }
} else if (cmd === "init") {
	if (existsSync(DIR)) die(`${DIR}/ already exists`);
	mkdirSync(DIR);
	for (const [name, content] of Object.entries(files)) writeFileSync(join(DIR, name), content);
	writeFileSync(join(DIR, ".dev.vars"), `ADMIN_KEY=${randomBytes(18).toString("base64url")}\n`);
	console.log(`Created ${DIR}/. Next: npm i enterprised-sdk wrangler, then npx enterprised dev`);
	console.log(`Keep ${DIR}/.dev.vars out of git: it holds your local admin key.`);
} else if (cmd === "dev") {
	if (!existsSync(join(DIR, "wrangler.jsonc"))) die("run enterprised init first");
	console.log(`Admin panel: http://localhost:8787/admin (key in ${DIR}/.dev.vars)`);
	spawnSync("npx", ["wrangler", "dev", "-c", join(DIR, "wrangler.jsonc")], { stdio: "inherit" });
} else if (cmd === "create") {
	if (!arg) die("give the project a name: enterprised create my-app");
	const p = await call("", { name: arg });
	console.log(`Created ${p.slug}\n  API:       ${p.apiUrl}\n  Dashboard: ${p.dashboardUrl}\nDeploy your functions with: npx enterprised deploy ${p.slug}`);
} else if (cmd === "deploy") {
	if (!arg) die("say which project: enterprised deploy <project>");
	if (!existsSync(join(DIR, "wrangler.jsonc"))) die("run enterprised init first");
	const out = join(".enterprised", "build", "worker.js");
	const built = spawnSync("npx", ["esbuild", join(DIR, "worker.ts"), ...ESBUILD, `--outfile=${out}`], { stdio: ["ignore", "ignore", "inherit"] });
	if (built.status !== 0) die("the build failed (see above)");
	const modules = [{ name: "worker.js", content: readFileSync(out, "utf8") }];
	const main = "worker.js";
	const dir = flag("--site");
	let site: { files: { path: string; content: string; encoding: "base64" }[]; spa: boolean } | undefined;
	if (dir !== undefined) {
		if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) die(`--site needs your built frontend's folder, like --site dist`);
		const paths = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile() && !f.split(/[\\/]/).some((part) => part.startsWith(".")));
		if (!paths.length) die(`${dir} has no files; build your frontend first`);
		site = { files: paths.map((f) => ({ path: f.split("\\").join("/"), content: readFileSync(join(dir, f)).toString("base64"), encoding: "base64" })), spa: rest.includes("--spa") };
	}
	const p = await call(`/${encodeURIComponent(arg)}/deploy`, { main, modules, ...(site ? { site } : {}) });
	console.log(`Deployed ${arg}${site ? ` with ${site.files.length} site files` : ""}\n  API:       ${p.apiUrl}\n  Dashboard: ${p.dashboardUrl}${p.siteUrl ? `\n  Site:      ${p.siteUrl}` : ""}`);
} else {
	console.log("Usage: enterprised <init | dev | create <name> | deploy <project> [--site <folder>] [--spa]>");
	if (cmd) process.exit(1);
}
