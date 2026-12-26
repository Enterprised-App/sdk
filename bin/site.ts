// enterprised deploy, for a static site such as an Astro build: no backend folder, no project to create first.
//   enterprised deploy [--site dist] [--name my-site] [--spa]
// Finds the build folder (dist, build or out), names the site after package.json, signs you in on the first run (in a
// terminal) and publishes. The same name again replaces the files. The server is POST /api/sites in enterprised-app.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { APP, EXIT, NOT_LOGGED_IN, fail, getToken, out } from "./agent.ts";
import { runAuth } from "./login.ts";

const BUILD_DIRS = ["dist", "build", "out"];
const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

/** Every file of a built site, paths relative to the folder; dot-files and dot-folders are left out. */
export function readSite(dir: string) {
	const paths = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile() && !f.split(/[\\/]/).some((part) => part.startsWith(".")));
	return paths.map((f) => ({ path: f.split("\\").join("/"), content: readFileSync(join(dir, f)).toString("base64"), encoding: "base64" as const }));
}

/** The folder to publish: the one asked for, else the first build folder that has an index.html. */
export function findSiteDir(cwd: string, asked?: string) {
	if (asked) return existsSync(join(resolve(cwd, asked), "index.html")) ? asked : null;
	return BUILD_DIRS.find((d) => existsSync(join(cwd, d, "index.html"))) ?? null;
}

/** The site's name: --name, else package.json's name without its @scope, else the folder's name. */
export function siteName(cwd: string, asked?: string) {
	if (asked) return asked;
	let name = "";
	try { name = String(JSON.parse(read(join(cwd, "package.json"))).name ?? ""); } catch { /* no package.json */ }
	return name.replace(/^@[^/]+\//, "") || basename(cwd);
}

const usesAstro = (cwd: string) => /"astro"\s*:/.test(read(join(cwd, "package.json")));
/** Astro with an adapter or output: "server" renders on demand; only the static files are hosted today. */
const onDemand = (cwd: string) => ["mjs", "ts", "js", "mts"].some((x) => /output\s*:\s*["']server["']|adapter\s*:/.test(read(join(cwd, `astro.config.${x}`))));

export async function deployStatic(args: string[]) {
	const { values } = parseArgs({ args, strict: false, options: { site: { type: "string" }, name: { type: "string" }, spa: { type: "boolean" } } });
	const cwd = process.cwd();
	const asked = typeof values.site === "string" && values.site ? values.site : undefined;
	const dir = findSiteDir(cwd, asked);
	if (!dir) {
		if (asked) fail("no_site_files", `${asked}/ has no index.html`, "build your site first, then deploy again", EXIT.error);
		fail("no_site_files", "no built site here (looked for dist/, build/ and out/ with an index.html)", usesAstro(cwd) ? "run `npm run build` (Astro writes to dist/), then deploy again" : "build your site, then run this again, or name the folder: enterprised deploy --site <folder>", EXIT.error);
	}
	if (usesAstro(cwd) && onDemand(cwd)) process.stderr.write("enterprised: this Astro project renders on demand (an adapter or output: \"server\"). Only the built static files are published; pages that need a server will not work.\n");

	let token = getToken();
	if (!token) {
		if (!(process.stdin.isTTY && process.stdout.isTTY)) fail(NOT_LOGGED_IN[0], NOT_LOGGED_IN[1], NOT_LOGGED_IN[2], EXIT.auth);
		process.stderr.write("You are not signed in yet, so opening the browser to sign in first.\n");
		if ((await runAuth("login", [], (s) => process.stderr.write(s))) !== 0) process.exit(EXIT.auth);
		token = getToken();
		if (!token) fail(NOT_LOGGED_IN[0], NOT_LOGGED_IN[1], NOT_LOGGED_IN[2], EXIT.auth);
	}

	const files = readSite(resolve(cwd, dir));
	const name = siteName(cwd, typeof values.name === "string" ? values.name : undefined);
	const res = await fetch(`${APP}/api/sites`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ name, files, spa: values.spa === true }) })
		.catch((e) => fail("network", `could not reach ${APP}: ${e.message}`));
	const data = (await res.json().catch(() => ({ error: `The server answered ${res.status}` }))) as { error?: string; slug?: string; siteUrl?: string | null; note?: string; created?: boolean };
	if (res.status === 401) fail("not_logged_in", String(data.error ?? "The token was rejected"), "run `npx enterprised login --start` (give the user the link it prints at once, then run `login --wait`), or create a new token at https://app.enterprised.app/agent", EXIT.auth);
	if (res.status === 409) fail("name_taken", String(data.error), "pick another name: enterprised deploy --name <name>", EXIT.conflict);
	if (!res.ok) fail("api_error", String(data.error ?? res.status));
	out({ site: data.slug, siteUrl: data.siteUrl ?? null, files: files.length, created: !!data.created, ...(data.note ? { note: data.note } : {}) },
		`${data.created ? "Published" : "Updated"} ${data.slug} (${files.length} files from ${dir}/)\n  ${data.siteUrl ?? data.note ?? "Done."}\nRun the same command again to update it.`);
}
