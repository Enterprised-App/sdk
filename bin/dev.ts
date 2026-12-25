// enterprised dev / test-call: run the project locally and call its functions without curl.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT, JSON_MODE, fail } from "./agent.ts";

const DEV_FILE = join(".enterprised", "dev.json");
const DIR = "enterprised";

export function dev(args: string[]) {
	if (!existsSync(join(DIR, "wrangler.jsonc"))) fail("no_project", `no ${DIR}/ folder here`, "run `npx enterprised init` first", EXIT.error);
	const port = args.includes("--port") ? args[args.indexOf("--port") + 1] : undefined;
	const child = spawn("npx", ["wrangler", "dev", "-c", join(DIR, "wrangler.jsonc"), ...(port ? ["--port", port] : [])], { stdio: ["inherit", "pipe", "pipe"] });
	// In --json mode stdout is reserved for the one ready line; wrangler's own output goes to stderr.
	const sink = JSON_MODE ? process.stderr : process.stdout;
	let announced = false;
	const watch = (chunk: Buffer, to: NodeJS.WriteStream) => {
		to.write(chunk);
		const m = !announced && chunk.toString().replace(/\x1b\[[0-9;]*m/g, "").match(/Ready on (https?:\/\/[^\s]+)/);
		if (!m) return;
		announced = true;
		const url = m[1].replace(/\/$/, "").replace("0.0.0.0", "localhost").replace("127.0.0.1", "localhost");
		mkdirSync(".enterprised", { recursive: true });
		writeFileSync(DEV_FILE, JSON.stringify({ url }));
		const info = { ready: true, url, adminUrl: `${url}/admin`, port: Number(new URL(url).port) };
		console.log(JSON_MODE ? JSON.stringify(info) : `Ready: ${url}\nAdmin panel: ${url}/admin (key in ${DIR}/.dev.vars)\nTest a function: npx enterprised test-call <function> '<json args>'`);
	};
	child.stdout.on("data", (c) => watch(c, sink));
	child.stderr.on("data", (c) => watch(c, process.stderr));
	for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => child.kill(s));
	child.on("exit", (code) => { rmSync(DEV_FILE, { force: true }); process.exit(code ?? 0); });
}

/** Calls a function on the local dev server. Without --kind it tries query, then mutation, then action. */
export async function testCall(fn: string | undefined, rawArgs: string | undefined, args: string[]) {
	if (!fn) fail("usage", "say which function: enterprised test-call <function> '<json args>'", "e.g. npx enterprised test-call listTasks '{}'", EXIT.usage);
	let fnArgs: unknown = {};
	try { if (rawArgs && !rawArgs.startsWith("--")) fnArgs = JSON.parse(rawArgs); } catch { fail("usage", "the arguments aren't valid JSON", `quote them, e.g. '{"text":"hi"}'`, EXIT.usage); }
	const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
	let url = flag("--url");
	if (!url && existsSync(DEV_FILE)) url = (JSON.parse(readFileSync(DEV_FILE, "utf8")) as { url: string }).url;
	url = (url ?? "http://localhost:8787").replace(/\/$/, "");
	const kinds = flag("--kind") ? [flag("--kind")!] : ["query", "mutation", "action"];
	if (!kinds.every((k) => ["query", "mutation", "action"].includes(k))) fail("usage", `--kind must be query, mutation or action`, "", EXIT.usage);
	let last = { status: 0, body: {} as Record<string, unknown> };
	for (const kind of kinds) {
		let res: Response;
		try { res = await fetch(`${url}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: fn, args: fnArgs }) }); }
		catch { fail("dev_not_running", `couldn't reach ${url}`, "start it with `npx enterprised dev` (in the background), then try again"); }
		last = { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
		if (res.ok) { console.log(JSON.stringify({ ok: true, kind, ...last.body })); return; }
		// A function of another kind answers with an error naming that; try the next kind.
		if (kinds.length === 1 || !/query|mutation|action/i.test(String(last.body.error))) break;
	}
	fail("function_error", String(last.body.error ?? `the server answered ${last.status}`), "read the message, fix the function, and call it again");
}
