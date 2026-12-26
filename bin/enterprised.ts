#!/usr/bin/env node
// enterprised: the developer CLI.
//   enterprised init                 add an enterprised/ folder (schema, functions, worker) to this app
//     --template social              a working social app instead: profiles, posts, follows, likes, comments, notifications, photos, and a web app
//   enterprised dev                  run it locally (wrangler dev), admin panel at http://localhost:8787/admin
//   enterprised create <name>        create a project on Enterprised and print its URLs
//   enterprised deploy <project>     bundle enterprised/ and run it on Enterprised's compute
//     --site <folder>                 also publish a built frontend (dist, build…) at the project's site address
//     --spa                           a single-page app: unknown paths get index.html
//   enterprised deploy               a static site (an Astro build, say) in one command: finds dist/, signs you in, publishes. --site <folder>, --name <name>
//   enterprised doctor               check the project and your token, with a fix for each problem
//   enterprised chat                 talk to Enterprised AI about a store (bare `enterprised` in a terminal too); chat "<message>" --store <slug> [--build] [--json] asks once
//                                    Build mode edits the store and shows each change as a diff. Needs `enterprised login`
//   enterprised test-call <fn> '<json>'   call a function on the running dev server
// --json prints one JSON line; errors are {"ok":false,"error","code","reason","fix"}. Same conventions as the store CLI.
// Exit codes: 0 done, 1 failed, 2 usage, 3 conflict, 4 not signed in. Never prompts.
//   enterprised login | whoami | logout   sign in in the browser (--no-browser, --read, --json), see who you are, sign out
// Needs a token (ENTERPRISED_TOKEN, or the account one that enterprised login stores in ~/.config/enterprised/config.json) for create and deploy.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { AGENT_DOC, APP, EXIT, FORCE, NOT_LOGGED_IN, argv, fail, getToken, out } from "./agent.ts";
import { DIR, runDoctor, typecheck } from "./doctor.ts";
import { dev, testCall } from "./dev.ts";
import { runAuth } from "./login.ts";
import { runChat } from "./chat.ts";
import { deployStatic } from "./site.ts";
import { initTemplate } from "./templates.ts";

const [, , cmd, arg, ...rest] = argv;
const flag = (name: string) => rest.indexOf(name) >= 0 ? rest[rest.indexOf(name) + 1] ?? "" : undefined;
/** One ES module for the Workers runtime; cloudflare:* stays an import the runtime provides. */
export const ESBUILD = ["--bundle", "--format=esm", "--platform=neutral", "--target=es2022", "--main-fields=module,main", "--conditions=workerd,worker,import", "--external:cloudflare:*", "--log-level=warning"];

const die = (message: string, code = "error", fix = "", exit: number = EXIT.error): never => fail(code, message, fix, exit);

async function call(path: string, body: unknown) {
	const token = getToken();
	if (!token) fail(NOT_LOGGED_IN[0], NOT_LOGGED_IN[1], NOT_LOGGED_IN[2], EXIT.auth);
	const res = await fetch(`${APP}/api/projects${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).catch((e) => fail("network", `Could not reach ${APP}: ${(e as Error).cause ?? (e as Error).message}`, "check your network, or ENTERPRISED_URL"));
	const data = (await res.json().catch(() => ({ error: `The server answered ${res.status}` }))) as Record<string, unknown>;
	if (res.status === 401) fail("not_logged_in", String(data.error ?? "The token was rejected"), "run `npx enterprised login --start` (give the user the link it prints at once, then run `login --wait`), or create a new token at https://app.enterprised.app/agent", EXIT.auth);
	if (!res.ok) fail("api_error", String(data.error ?? res.status));
	return data;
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
	// Never overwrite: existing files are skipped unless --force.
	const written: string[] = [], skipped: string[] = [];
	const put = (path: string, content: string, always = false) => {
		if (existsSync(path) && (always || !FORCE)) skipped.push(path);
		else { writeFileSync(path, content); written.push(path); }
	};
	mkdirSync(DIR, { recursive: true });
	for (const [name, content] of Object.entries(files)) put(join(DIR, name), content);
	put(join(DIR, ".dev.vars"), `ADMIN_KEY=${randomBytes(18).toString("base64url")}\n`, true); // keep the existing admin key
	put("AGENTS.md", AGENT_DOC);
	put("CLAUDE.md", AGENT_DOC);
	out({ written, skipped }, `${written.length ? `Wrote ${written.join(", ")}.` : "Nothing new to write."}${skipped.length ? ` Left alone (use --force to overwrite): ${skipped.join(", ")}.` : ""}\nNext: npm i enterprised-sdk wrangler, then npx enterprised dev\nKeep ${DIR}/.dev.vars out of git: it holds your local admin key.`);
} else if (cmd === "dev") {
	dev([arg ?? "", ...rest]);
} else if (cmd === "test-call") {
	await testCall(arg, rest[0], rest);
} else if (cmd === "doctor") {
	await runDoctor();
} else if (cmd === "chat") {
	await runChat(process.argv.slice(3));
} else if (cmd === "create") {
	if (!arg) die("give the project a name: enterprised create my-app", "usage", "", EXIT.usage);
	const p = await call("", { name: arg });
	out({ project: p.slug, apiUrl: p.apiUrl, dashboardUrl: p.dashboardUrl }, `Created ${p.slug}\n  API:       ${p.apiUrl}\n  Dashboard: ${p.dashboardUrl}\nDeploy your functions with: npx enterprised deploy ${p.slug}`);
} else if (cmd === "deploy" && (!arg || arg.startsWith("--")) && !existsSync(join(DIR, "wrangler.jsonc"))) {
	await deployStatic(process.argv.slice(3)); // a static site, like an Astro build: no project, no backend folder
} else if (cmd === "deploy") {
	if (!arg) die("say which project: enterprised deploy <project>", "usage", "", EXIT.usage);
	if (!existsSync(join(DIR, "wrangler.jsonc"))) die(`no ${DIR}/ folder here`, "no_project", "run `npx enterprised init` first");
	if (!getToken()) fail(NOT_LOGGED_IN[0], NOT_LOGGED_IN[1], NOT_LOGGED_IN[2], EXIT.auth); // before building, so an agent learns it early
	const tc = typecheck();
	if (tc.status === "fail" && !FORCE) die(tc.message, "type_errors", tc.fix + " (or --force to deploy anyway)");
	const outFile = join(".enterprised", "build", "worker.js");
	const built = spawnSync("npx", ["esbuild", join(DIR, "worker.ts"), ...ESBUILD, `--outfile=${outFile}`], { stdio: ["ignore", "ignore", "inherit"] });
	if (built.status !== 0) die("the build failed (see above)", "build_failed", "fix the errors esbuild printed above");
	const modules = [{ name: "worker.js", content: readFileSync(outFile, "utf8") }];
	const main = "worker.js";
	const dir = flag("--site");
	let site: { files: { path: string; content: string; encoding: "base64" }[]; spa: boolean } | undefined;
	if (dir !== undefined) {
		if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) die(`--site needs your built frontend's folder, like --site dist`, "usage", "", EXIT.usage);
		const paths = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile() && !f.split(/[\\/]/).some((part) => part.startsWith(".")));
		if (!paths.length) die(`${dir} has no files; build your frontend first`, "no_site_files", "run your frontend build, then deploy again");
		site = { files: paths.map((f) => ({ path: f.split("\\").join("/"), content: readFileSync(join(dir, f)).toString("base64"), encoding: "base64" })), spa: rest.includes("--spa") };
	}
	const p = await call(`/${encodeURIComponent(arg)}/deploy`, { main, modules, ...(site ? { site } : {}) });
	out({ project: arg, apiUrl: p.apiUrl, dashboardUrl: p.dashboardUrl, siteUrl: p.siteUrl, siteFiles: site?.files.length ?? 0 }, `Deployed ${arg}${site ? ` with ${site.files.length} site files` : ""}\n  Live URL:  ${p.apiUrl}\n  Dashboard: ${p.dashboardUrl}${p.siteUrl ? `\n  Site:      ${p.siteUrl}` : ""}`);
} else if (!cmd && process.stdin.isTTY && process.stdout.isTTY && !process.env.CI) {
	await runChat([]); // a bare `enterprised` in a terminal opens the chat
} else {
	if (cmd) fail("usage", `unknown command "${cmd}"`, "enterprised <init | chat | dev | doctor | deploy [--site <folder>] [--name <name>] | test-call <fn> '<json>' | create <name> | deploy <project> [--site <folder>] [--spa]> [--json]", EXIT.usage);
	console.log("Usage: enterprised <init | chat | dev | doctor | deploy [--site <folder>] [--name <name>] | test-call <fn> '<json>' | create <name> | deploy <project> [--site <folder>] [--spa]> [--json]");
}
