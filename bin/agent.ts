// Shared by the CLI for agents (Claude Code, Codex) and CI: --json output, stable exit codes, no prompts.
// Same conventions as the store CLI (enterprised-app/packages/cli): exit 0 done, 1 failed, 2 usage, 3 conflict, 4 not signed in.
// With --json an error is one stdout line: {"ok":false,"error":"...","code":<exit code>,"reason":"snake_case","fix":"..."}.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXIT = { ok: 0, error: 1, usage: 2, conflict: 3, auth: 4 } as const;
const FLAGS = ["--json", "--yes", "--force"];
export const argv = process.argv.filter((a) => !FLAGS.includes(a));
export const JSON_MODE = process.argv.includes("--json");
export const FORCE = process.argv.includes("--force");
/** The CLI never prompts today; if it ever does, ask only when this is false (a terminal on both ends, no CI, no --yes). */
export const NON_INTERACTIVE = process.argv.includes("--yes") || !!process.env.CI || !(process.stdin.isTTY && process.stdout.isTTY);

export function fail(reason: string, message: string, fix = "", exit: number = EXIT.error): never {
	if (JSON_MODE) console.log(JSON.stringify({ ok: false, error: message, code: exit, reason, fix }));
	else console.error(`enterprised: ${message}${fix ? `\n  fix: ${fix}` : ""}`);
	process.exit(exit);
}

/** One JSON line with --json, otherwise the human text. */
export function out(data: Record<string, unknown>, text: string) {
	console.log(JSON_MODE ? JSON.stringify({ ok: true, ...data }) : text);
}

export const APP = (process.env.ENTERPRISED_URL ?? "https://app.enterprised.app").replace(/\/$/, "");

/** ENTERPRISED_TOKEN, else the `account` key of the store CLI's config file (written by `enterprised login`). Never printed. */
export function getToken(): string | undefined {
	if (process.env.ENTERPRISED_TOKEN) return process.env.ENTERPRISED_TOKEN;
	const file = join(process.env.ENTERPRISED_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "enterprised"), "config.json");
	if (!existsSync(file)) return undefined;
	try {
		const c = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		const a = c.account;
		const t = typeof a === "string" ? a : (a as Record<string, unknown> | undefined)?.token ?? (a as Record<string, unknown> | undefined)?.key;
		return typeof t === "string" && t ? t : undefined;
	} catch { return undefined; }
}

export const NOT_LOGGED_IN = ["not_logged_in", "No token found.", "run `npx enterprised login`, or set ENTERPRISED_TOKEN (create one at https://app.enterprised.app/agent)"] as const;

/** Written as AGENTS.md and CLAUDE.md by `enterprised init`. */
export const AGENT_DOC = `# Working on this project (for coding agents)

This app uses Enterprised as its backend. The backend lives in \`enterprised/\`:

- \`enterprised/schema.ts\`: the tables (\`defineSchema\`, \`defineTable\`, \`v\`).
- \`enterprised/functions.ts\`: queries, mutations and actions the app calls.
- \`enterprised/worker.ts\`: wires schema and functions together. Rarely needs edits.
- \`enterprised/wrangler.jsonc\`: local dev config. \`enterprised/.dev.vars\` holds the local admin key.

## The loop

1. \`npx enterprised dev --json\` (run it in the background). It prints one JSON line when ready: \`{"ready":true,"url":...,"adminUrl":...,"port":...}\`.
2. Test your functions against that local server before anything else:
   \`npx enterprised test-call listTasks '{}'\` and \`npx enterprised test-call addTask '{"text":"hello"}'\`.
   (\`--kind query|mutation|action\` if it guesses the kind wrong.) No curl needed.
3. \`npx enterprised doctor --json\` to check the project, then \`npx enterprised deploy <name> --json\`.

Test locally before you deploy. Deploy refuses to run while \`schema.ts\` or \`functions.ts\` have type errors (\`--force\` skips that check; don't, unless asked).

## Reading errors

Pass \`--json\` to \`create\`, \`deploy\`, \`doctor\` and \`init\`. Failures are one stdout line: \`{"ok":false,"error","code","reason","fix"}\`. Do what \`fix\` says.
Exit codes: 0 ok, 1 error, 2 usage, 3 conflict, 4 not logged in. The CLI never prompts when stdin isn't a terminal, or when \`CI\` or \`--yes\` is set.

## The token

\`create\` and \`deploy\` need a token: \`npx enterprised login\`, or the \`ENTERPRISED_TOKEN\` environment variable. Never print it, put it in a file in the repo, or commit it. Keep \`enterprised/.dev.vars\` and \`.enterprised/\` out of git too.

## The dashboard

Every deployed project has a dashboard (the URL is printed by \`create\` and \`deploy\`): tables and data, function runs and logs, files, sign-in providers, environment values and integrations. The local admin panel at \`<local url>/admin\` shows the same for dev; its key is in \`enterprised/.dev.vars\`.
`;
