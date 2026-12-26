// enterprised chat: talk to Enterprised AI about one of your stores, from the terminal. Bare `enterprised` in a terminal opens it too.
//   enterprised chat [--store <slug>] [--build]     a conversation; /build and /ask switch modes, /help lists the rest
//   enterprised chat "<message>" --store <slug> [--build] [--json]    one message, one answer, then exit (--json: one JSON event per line, for agents)
// Ask mode only reads the store. Build mode edits its files (they go live when published) and shows each change as a diff.
// No dependencies: Node's readline and ANSI colour. The server is POST /api/assistant (enterprised-app/workers/lib/assistant.ts).
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { APP, EXIT, fail, getToken, NOT_LOGGED_IN } from "./agent.ts";
import { diffLines, diffStats } from "./diff.ts";

const color = !!stdout.isTTY && !process.env.NO_COLOR;
const paint = (open: string) => (s: string) => (color ? `\x1b[${open}m${s}\x1b[0m` : s);
const accent = paint("38;2;125;86;244"), dim = paint("2"), bold = paint("1"), green = paint("32"), red = paint("31"), cyan = paint("36"), yellow = paint("33");
const say = (s = "") => stdout.write(s + "\n");

type Ev = { event: string; data: any };
type Info = { ai: boolean; canBuild: boolean; stores: { slug: string; name: string }[] };
type Change = { path: string; before?: string; after?: string; large?: boolean };

const LABEL: Record<string, string> = { list_files: "Looking at your files", read_file: "Reading", write_file: "Editing", delete_file: "Deleting", publish: "Publishing", list_posts: "Looking at your posts", read_post: "Reading", save_post: "Saving" };
const MAX_DIFF_LINES = 40;

async function api(token: string, path: string, init: RequestInit = {}) {
	const res = await fetch(`${APP}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } }).catch((e) => fail("network", `could not reach ${APP}: ${e.message}`));
	if (res.status === 401) fail("not_logged_in", "The server did not accept your sign-in", "run `enterprised login` again", EXIT.auth);
	return res;
}

/** The server-sent events of one reply: text, tool, tool_input, changed, error, done. */
async function* turn(token: string, body: unknown, signal?: AbortSignal): AsyncGenerator<Ev> {
	const res = await api(token, "/api/assistant", { method: "POST", body: JSON.stringify(body), signal });
	if (!res.ok || !res.body) fail("api_error", String(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `The server answered ${res.status}`));
	const decoder = new TextDecoder();
	let buf = "";
	for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
		buf += decoder.decode(part, { stream: true });
		let i: number;
		while ((i = buf.indexOf("\n\n")) >= 0) {
			const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
			const event = chunk.match(/^event: (.*)$/m)?.[1];
			if (event) yield { event, data: JSON.parse(chunk.match(/^data: (.*)$/m)?.[1] ?? "null") };
		}
	}
}

function showDiff(c: Change) {
	if (c.large) return say(dim(`    ${c.path}: too large to show a diff`));
	if (c.before === undefined || c.after === undefined) return say(dim(`    ${c.path} changed`));
	const d = diffLines(c.before, c.after);
	if (!d.length) return;
	const { added, removed } = diffStats(d);
	say(`    ${bold(c.path)} ${green(`+${added}`)} ${red(`-${removed}`)}`);
	for (const l of d.slice(0, MAX_DIFF_LINES)) say(`    ${l.kind === "@" ? cyan(l.text) : l.kind === "+" ? green(`+${l.text}`) : l.kind === "-" ? red(`-${l.text}`) : dim(` ${l.text}`)}`);
	if (d.length > MAX_DIFF_LINES) say(dim(`    … ${d.length - MAX_DIFF_LINES} more lines`));
}

/** Draws one reply for a person: streamed text, a spinner while it works, a line per step, a diff per change. */
function screen() {
	const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
	let timer: NodeJS.Timeout | null = null, frame = 0, label = "Thinking", openLine = false;
	const spin = (l: string) => { label = l; if (color && !timer) timer = setInterval(() => stdout.write(`\r${accent(FRAMES[frame++ % FRAMES.length])} ${dim(`${label}…`)}`), 80); };
	const still = () => { if (timer) { clearInterval(timer); timer = null; stdout.write("\r\x1b[2K"); } };
	const newline = () => { if (openLine) { say(); openLine = false; } };
	return {
		start: () => spin("Thinking"),
		stop: () => { still(); newline(); },
		on({ event, data }: Ev) {
			if (event === "text") { still(); stdout.write(data); openLine = !String(data).endsWith("\n"); }
			else if (event === "tool_input") {
				still(); newline();
				const name = tools.get(data.id) ?? "";
				say(`  ${accent("◆")} ${LABEL[name] ?? name}${data.input?.path ? ` ${bold(data.input.path)}` : ""}`);
				spin("Working");
			} else if (event === "tool") tools.set(data.id, data.name);
			else if (event === "changed") { still(); newline(); showDiff(data); spin("Working"); }
			else if (event === "error") { still(); newline(); say(red(`  ${data}`)); }
		},
	};
}
const tools = new Map<string, string>();

function box(rows: [string, (s: string) => string][]) {
	const w = Math.max(...rows.map(([t]) => t.length)) + 2;
	say(accent(`╭${"─".repeat(w)}╮`));
	for (const [t, style] of rows) say(`${accent("│")} ${style(t)}${" ".repeat(w - t.length - 1)}${accent("│")}`);
	say(accent(`╰${"─".repeat(w)}╯`));
}

export async function runChat(args: string[]) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: false, options: { store: { type: "string" }, build: { type: "boolean" }, json: { type: "boolean" } } });
	const token = getToken();
	if (!token) fail(NOT_LOGGED_IN[0], NOT_LOGGED_IN[1], NOT_LOGGED_IN[2], EXIT.auth);
	const res = await api(token, "/api/assistant");
	if (!res.ok) fail("api_error", `the server answered ${res.status}`);
	const info = (await res.json()) as Info;
	if (!info.ai) fail("unavailable", "Enterprised AI is not turned on on this server", "use Claude Code or Codex with the MCP server instead");
	if (!info.stores.length) fail("no_store", "you have no stores yet", "create one at https://app.enterprised.app");

	const message = positionals.join(" ").trim();
	const interactive = !message && !!stdin.isTTY && !!stdout.isTTY;
	if (!message && !interactive) fail("usage", "chat needs a terminal, or a message: enterprised chat \"<message>\" --store <slug>", "", EXIT.usage);
	let store = typeof values.store === "string" ? info.stores.find((s) => s.slug === values.store) : info.stores.length === 1 ? info.stores[0] : undefined;
	if (typeof values.store === "string" && !store) fail("no_store", `no store "${values.store}" on your account`, `your stores: ${info.stores.map((s) => s.slug).join(", ")}`, EXIT.usage);
	let mode: "ask" | "build" = values.build && info.canBuild ? "build" : "ask";
	if (values.build && !info.canBuild) fail("read_only", "this sign-in can only ask, not change a store", "run `enterprised login` with full access", EXIT.usage);
	let api_: unknown[] = []; // the assistant's own transcript, returned after each reply

	async function ask(text: string, ui: ReturnType<typeof screen> | null, signal?: AbortSignal) {
		let failed = false;
		for await (const ev of turn(token!, { store: store!.slug, messages: [...api_, { role: "user", content: text }], mode, diff: true }, signal)) {
			if (values.json) console.log(JSON.stringify({ event: ev.event, ...(ev.event === "done" ? {} : { data: ev.data }) }));
			else ui?.on(ev);
			if (ev.event === "error") failed = true;
			else if (ev.event === "done") api_ = ev.data.messages;
		}
		return !failed;
	}

	if (!interactive) {
		if (!store) fail("usage", "say which store: --store <slug>", `your stores: ${info.stores.map((s) => s.slug).join(", ")}`, EXIT.usage);
		const ui = values.json ? null : screen();
		ui?.start();
		const ok = await ask(message, ui).catch((e) => { ui?.stop(); throw e; });
		ui?.stop();
		process.exit(ok ? EXIT.ok : EXIT.error);
	}

	const rl = createInterface({ input: stdin, output: stdout, terminal: true });
	let running: AbortController | null = null;
	rl.on("SIGINT", () => { if (running) running.abort(); else rl.close(); });
	if (!store) {
		info.stores.forEach((s, i) => say(`  ${accent(String(i + 1))} ${s.name} ${dim(s.slug)}`));
		const n = Number(await rl.question(`${bold("Which store?")} ${dim("(number)")} `).catch(() => "")) - 1;
		store = info.stores[n];
		if (!store) { rl.close(); return fail("usage", "that is not one of the stores listed", "", EXIT.usage); }
	}
	say();
	box([[`enterprised · ${store.name}`, bold], ["Enterprised AI", dim], [info.canBuild ? "/build lets it edit · /ask reads only · /help" : "read-only sign-in: it can look, not change", dim]]);
	say();
	const help = () => say(dim("  /build  let it edit this store     /ask  read only     /new  start over\n  /store  switch store               /exit  leave        Ctrl+C  stop a reply"));

	for (;;) {
		const line = await rl.question(`${mode === "build" ? yellow("build") : accent("ask")} ${bold("❯")} `).catch(() => null);
		if (line === null) break;
		const text = line.trim();
		if (!text) continue;
		if (text === "/exit" || text === "/quit") break;
		if (text === "/help") { help(); continue; }
		if (text === "/new") { api_ = []; say(dim("  Fresh conversation.")); continue; }
		if (text === "/ask") { mode = "ask"; say(dim("  Ask mode: it reads your store and changes nothing.")); continue; }
		if (text === "/build") { if (info.canBuild) { mode = "build"; say(dim("  Build mode: it can edit files. Changes go live when published.")); } else say(red("  This sign-in is read-only.")); continue; }
		if (text.startsWith("/store")) {
			const next = info.stores.find((s) => s.slug === text.slice(6).trim());
			if (next) { store = next; api_ = []; say(dim(`  Now on ${next.name}.`)); } else say(dim(`  Your stores: ${info.stores.map((s) => s.slug).join(", ")}`));
			continue;
		}
		running = new AbortController();
		const ui = screen();
		ui.start();
		try { await ask(text, ui, running.signal); }
		catch (e) { ui.stop(); if (!running.signal.aborted) say(red(`  ${(e as Error).message}`)); else say(dim("  Stopped.")); }
		ui.stop();
		running = null;
		say();
	}
	rl.close();
	say(dim("Bye."));
}
