// enterprised doctor: what is wrong with this project, and the fix for each thing.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { APP, EXIT, JSON_MODE, getToken } from "./agent.ts";

export const DIR = "enterprised";
export type Check = { name: string; status: "ok" | "warn" | "fail"; message: string; fix?: string };

const bin = (name: string) => join("node_modules", ".bin", name);

/** Typecheck schema.ts and functions.ts with tsc if the project has it; null when tsc isn't there. */
export function typecheck(): Check {
	const files = ["schema.ts", "functions.ts"].map((f) => join(DIR, f)).filter(existsSync);
	if (!existsSync(bin("tsc"))) return { name: "typecheck", status: "warn", message: "tsc isn't installed, so schema.ts and functions.ts weren't typechecked", fix: "npm i -D typescript" };
	const r = spawnSync(bin("tsc"), ["--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", "--allowImportingTsExtensions", "--pretty", "false", ...files], { encoding: "utf8" });
	if (r.status === 0) return { name: "typecheck", status: "ok", message: "schema.ts and functions.ts compile" };
	const errors = (r.stdout + r.stderr).trim().split("\n").filter((l) => l.includes("error TS")).slice(0, 10);
	return { name: "typecheck", status: "fail", message: errors.join("\n") || "tsc failed", fix: "fix the type errors above, then run `npx enterprised doctor` again" };
}

async function tokenChecks(): Promise<Check[]> {
	const token = getToken();
	if (!token) return [{ name: "token", status: "fail", message: "no token (ENTERPRISED_TOKEN or the one `enterprised login` stores)", fix: "run `npx enterprised login`, or set ENTERPRISED_TOKEN (create one at https://app.enterprised.app/agent)" }];
	const checks: Check[] = [{ name: "token", status: "ok", message: "a token is present" }];
	try {
		const res = await fetch(`${APP}/api/whoami`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
		if (res.ok) checks.push({ name: "token-valid", status: "ok", message: `${APP} accepted the token` });
		else if (res.status === 401 || res.status === 403) checks.push({ name: "token-valid", status: "fail", message: `${APP} rejected the token (${res.status})`, fix: "run `npx enterprised login` again, or create a new token at https://app.enterprised.app/agent" });
		else checks.push({ name: "token-valid", status: "warn", message: `couldn't check the token: ${APP}/api/whoami answered ${res.status}` });
	} catch (e) {
		checks.push({ name: "token-valid", status: "warn", message: `couldn't reach ${APP}: ${(e as Error).message}`, fix: "check your network, or set ENTERPRISED_URL" });
	}
	return checks;
}

export async function runDoctor(): Promise<never> {
	const checks: Check[] = [];
	const major = Number(process.versions.node.split(".")[0]);
	checks.push(major >= 20 ? { name: "node", status: "ok", message: `Node ${process.versions.node}` } : { name: "node", status: "fail", message: `Node ${process.versions.node} is too old`, fix: "install Node 20 or newer" });
	const missing = ["schema.ts", "functions.ts", "worker.ts", "wrangler.jsonc"].filter((f) => !existsSync(join(DIR, f)));
	if (!existsSync(DIR)) checks.push({ name: "project", status: "fail", message: `no ${DIR}/ folder here`, fix: "run `npx enterprised init` in your app's root" });
	else if (missing.length) checks.push({ name: "project", status: "fail", message: `${DIR}/ is missing ${missing.join(", ")}`, fix: "run `npx enterprised init --force` (it will not touch other files)" });
	else checks.push({ name: "project", status: "ok", message: `${DIR}/ has schema, functions, worker and wrangler config` });
	if (existsSync(DIR)) checks.push(typecheck());
	checks.push(existsSync(bin("wrangler")) ? { name: "wrangler", status: "ok", message: "wrangler is installed" } : { name: "wrangler", status: "warn", message: "wrangler isn't installed (needed for `enterprised dev`)", fix: "npm i -D wrangler" });
	checks.push(...await tokenChecks());

	const failed = checks.filter((c) => c.status === "fail");
	const onlyAuth = failed.length > 0 && failed.every((c) => c.name.startsWith("token"));
	const exit = !failed.length ? EXIT.ok : onlyAuth ? EXIT.auth : EXIT.error;
	if (JSON_MODE) {
		const first = failed[0];
		console.log(JSON.stringify({ ok: !failed.length, checks, ...(first ? { error: first.message, code: exit, reason: onlyAuth ? "not_logged_in" : "doctor_failed", fix: first.fix ?? "" } : {}) }));
	} else {
		for (const c of checks) console.log(`${{ ok: "✓", warn: "!", fail: "✗" }[c.status]} ${c.name}: ${c.message}${c.fix && c.status !== "ok" ? `\n    fix: ${c.fix}` : ""}`);
	}
	process.exit(exit);
}
