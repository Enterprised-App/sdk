// enterprised login | whoami | logout: an account-level agent token for the CLI, as the store CLI (enterprised on npm)
// stores its keys: ~/.config/enterprised/config.json, mode 600, ENTERPRISED_CONFIG_DIR changes the folder. The token lives
// under `account`; the store CLI's `stores` and `default` are left alone. Exit codes: 0 done, 1 failed, 2 usage, 4 not signed in.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_SERVER = "https://app.enterprised.app";
export const NOT_SIGNED_IN = "Not signed in. Run `enterprised login`, or set ENTERPRISED_TOKEN.";
type Config = { server?: string; stores?: Record<string, unknown>; pending?: { server: string; deviceCode: string; interval: number; expiresAt: number; url: string; code: string }; account?: { token: string; server: string; email?: string | null; access?: string; tokenName?: string }; [k: string]: unknown };
class CliError extends Error { code: number; constructor(message: string, code = 1) { super(message); this.code = code; } }

const configPath = () => join(process.env.ENTERPRISED_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "enterprised"), "config.json");
const load = (): Config => { try { return JSON.parse(readFileSync(configPath(), "utf8")); } catch { return { stores: {} }; } };
function save(c: Config) {
	mkdirSync(dirname(configPath()), { recursive: true });
	writeFileSync(configPath(), JSON.stringify(c, null, "\t") + "\n", { mode: 0o600 });
	chmodSync(configPath(), 0o600); // writeFileSync's mode only applies to a new file
}
const base = (flags: { server?: string }) => (flags.server ?? process.env.ENTERPRISED_URL ?? load().account?.server ?? DEFAULT_SERVER).replace(/\/$/, "");

/** The token the CLI should use for this server: ENTERPRISED_TOKEN, else the one `login` stored for it, else null. */
export function accountToken(server: string): string | null {
	if (process.env.ENTERPRISED_TOKEN) return process.env.ENTERPRISED_TOKEN;
	const a = load().account;
	return a && a.server === server.replace(/\/$/, "") ? a.token : null;
}

/** Prints an error the way the store CLI does (JSON on stdout with --json) and exits. */
export function fail(message: string, code = 1, json = process.argv.includes("--json")): never {
	if (json) process.stdout.write(JSON.stringify({ ok: false, error: message, code }) + "\n"); else process.stderr.write(`enterprised: ${message}\n`);
	process.exit(code);
}

const opener = (url: string) => process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] as const : [process.platform === "darwin" ? "open" : "xdg-open", [url]] as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function login(flags: Flags, say: Say) {
	const server = base(flags);
	const post = async (path: string, body: unknown) => {
		const res = await fetch(`${server}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch((e) => { throw new CliError(`Could not reach ${server}: ${e.cause?.code ?? e.message}`); });
		return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
	};
	// --start prints the link and returns at once; --wait finishes it. A coding agent only sees a command's output when it exits, so the
	// one-command login (which waits up to 15 minutes) hides the link from the user until it is too late.
	let d: Record<string, any>;
	if (flags.wait) {
		const p = load().pending;
		if (!p || p.server !== server || p.expiresAt < Date.now()) throw new CliError("No login is waiting. Run `enterprised login --start` first.");
		d = { deviceCode: p.deviceCode, interval: p.interval, expiresIn: (p.expiresAt - Date.now()) / 1000 };
	} else {
		const start = await post("/oauth/device", { kind: "account", name: flags.name ?? hostname(), ...(flags.read ? { access: "read" } : {}) });
		if (start.status !== 200) throw new CliError(start.data.error ?? `The server answered ${start.status}`);
		d = start.data;
		if (flags.start) {
			const cfg = load();
			cfg.pending = { server, deviceCode: d.deviceCode, interval: d.interval, expiresAt: Date.now() + d.expiresIn * 1000, url: d.verificationUriComplete, code: d.userCode };
			save(cfg);
			return say({ ok: true, pending: true, url: d.verificationUriComplete, code: d.userCode, expiresInMinutes: Math.floor(d.expiresIn / 60), next: "Tell the user to open this link now and approve it, then run `enterprised login --wait`." },
				`Send this to the user right now: open ${d.verificationUriComplete} and check that the code is ${d.userCode}, then approve.\nThe link works for ${Math.floor(d.expiresIn / 60)} minutes. After you have sent it, run: enterprised login --wait`);
		}
	}
	if (!flags.wait) process.stderr.write(`Open ${d.verificationUriComplete}\nand check that the code is ${d.userCode}. Waiting for you to approve...\n`); // always shown, also with --json
	if (!flags.wait && !flags["no-browser"] && (process.stdout.isTTY || process.env.ENTERPRISED_OPEN)) {
		const [cmd, args] = opener(d.verificationUriComplete);
		spawn(process.env.ENTERPRISED_OPEN ?? cmd, process.env.ENTERPRISED_OPEN ? [d.verificationUriComplete] : args, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); // headless: the printed link is enough
	}
	const every = Number(process.env.ENTERPRISED_POLL_MS) || d.interval * 1000;
	for (const until = Date.now() + d.expiresIn * 1000; Date.now() < until; await sleep(every)) {
		const got = await post("/oauth/device/token", { deviceCode: d.deviceCode });
		if (got.status === 200) {
			const me = await fetch(`${server}/api/whoami`, { headers: { authorization: `Bearer ${got.data.token}` } }).then((r) => r.json()).catch(() => ({})) as Record<string, any>;
			const cfg = load();
			cfg.stores ??= {};
			delete cfg.pending;
			cfg.account = { token: got.data.token, server, email: me.email ?? null, access: got.data.access, tokenName: me.tokenName };
			save(cfg);
			return say({ ok: true, server, email: me.email ?? null, access: got.data.access }, `Signed in${me.email ? ` as ${me.email}` : ""} (${got.data.access === "read" ? "read only" : "full access"}).`);
		}
		if (got.data.error === "access_denied") throw new CliError("You cancelled the login.");
		if (got.data.error !== "authorization_pending") throw new CliError("The code expired. Run `enterprised login` again.");
	}
	throw new CliError("The code expired. Run `enterprised login` again.");
}

async function whoami(flags: Flags, say: Say) {
	const server = base(flags), token = accountToken(server);
	if (!token) throw new CliError(NOT_SIGNED_IN, 4);
	const res = await fetch(`${server}/api/whoami`, { headers: { authorization: `Bearer ${token}` } }).catch((e) => { throw new CliError(`Could not reach ${server}: ${e.cause?.code ?? e.message}`); });
	const me = (await res.json().catch(() => ({}))) as Record<string, any>;
	if (res.status === 401) throw new CliError("This token is not valid any more. Run `enterprised login`.", 4);
	if (!res.ok) throw new CliError(me.error ?? `The server answered ${res.status}`);
	say({ ok: true, server, email: me.email, tokenName: me.tokenName, access: me.access }, `${me.email} on ${server}\n  token: ${me.tokenName} (${me.access === "read" ? "read only" : "full access"})`);
}

function logout(_flags: Flags, say: Say) {
	const cfg = load(), had = !!cfg.account;
	delete cfg.account;
	if (had) save(cfg);
	say({ ok: true, signedOut: had }, `${had ? "Signed out." : "You were not signed in."} To disable the token everywhere, revoke it in Settings: ${(process.env.ENTERPRISED_URL ?? DEFAULT_SERVER).replace(/\/$/, "")}/agent${process.env.ENTERPRISED_TOKEN ? "\nENTERPRISED_TOKEN is still set in this shell." : ""}`);
}

type Flags = { json?: boolean; server?: string; name?: string; read?: boolean; "no-browser"?: boolean; start?: boolean; wait?: boolean };
type Say = (data: Record<string, unknown>, text: string) => void;

/** Runs login, whoami or logout and returns the exit code. */
export async function runAuth(cmd: "login" | "whoami" | "logout", argv: string[], write: (s: string) => unknown = (s) => process.stdout.write(s)): Promise<number> {
	let flags: Flags;
	try { flags = parseArgs({ args: argv, options: { json: { type: "boolean" }, server: { type: "string" }, name: { type: "string" }, read: { type: "boolean" }, "no-browser": { type: "boolean" }, start: { type: "boolean" }, wait: { type: "boolean" } }, allowPositionals: true }).values; }
	catch (e) { process.stderr.write(`${(e as Error).message}\n`); return 2; }
	const say: Say = (data, text) => write(flags.json ? JSON.stringify(data) + "\n" : `${text}\n`);
	try { await { login, whoami, logout }[cmd](flags, say); return 0; }
	catch (e) {
		if (!(e instanceof CliError)) throw e;
		if (flags.json) write(JSON.stringify({ ok: false, error: e.message, code: e.code }) + "\n"); else process.stderr.write(`${e.message}\n`);
		return e.code;
	}
}
