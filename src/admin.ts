// The admin panel: one page, no build step. Sidebar items are pages (#/data/<table>, #/functions, #/jobs, #/logs,
// #/files, #/env, #/settings).
// Every value from the project is written with textContent, never as HTML.
export const adminHtml = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Admin · Enterprised</title>
<style>
:root { --ink:#111; --muted:#6b6460; --line:#e6dfdb; --sand:#f3efec; --paper:#fff; --accent:#ff4f01; --mono: ui-monospace, "SF Mono", Menlo, monospace; }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--sand); }
button, a, [role=button] { cursor: pointer; }
button { font: inherit; border: 1px solid var(--line); background: var(--paper); color: var(--ink); border-radius: 8px; padding: 6px 12px; transition: background .15s, border-color .15s; }
button:hover { background: #faf8f6; border-color: #d6ccc6; }
button.primary { background: var(--ink); color: #fff; border-color: var(--ink); }
button.primary:hover { background: #2e2e2e; }
button.danger:hover { background: #fff1ec; border-color: var(--accent); color: #b33600; }
input, textarea { font: 13px/1.5 var(--mono); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; width: 100%; background: var(--paper); color: var(--ink); }
input:focus, textarea:focus { outline: 2px solid var(--ink); outline-offset: 1px; }
.app { display: grid; grid-template-columns: 240px 1fr; min-height: 100vh; }
aside { background: var(--paper); border-right: 1px solid var(--line); padding: 16px 12px; }
.brand { font-weight: 600; letter-spacing: -.02em; padding: 4px 8px 16px; display: flex; gap: 8px; align-items: center; }
.brand i { width: 10px; height: 10px; border-radius: 3px; background: var(--accent); }
.label { font: 11px/1 var(--mono); text-transform: uppercase; letter-spacing: .06em; color: var(--muted); padding: 16px 8px 8px; }
nav a { display: flex; justify-content: space-between; padding: 7px 8px; border-radius: 8px; color: var(--ink); text-decoration: none; }
nav a:hover { background: var(--sand); }
nav a[aria-current=page] { background: var(--ink); color: #fff; }
nav a small { color: inherit; opacity: .6; font-family: var(--mono); }
main { padding: 24px 28px; min-width: 0; }
h1 { font-size: 22px; letter-spacing: -.03em; margin: 0 0 4px; font-weight: 600; }
.sub { color: var(--muted); margin: 0 0 20px; }
.bar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
.bar input { max-width: 320px; }
.card { background: var(--paper); border: 1px solid var(--line); border-radius: 12px; overflow: auto; }
table { border-collapse: collapse; width: 100%; font: 12.5px/1.4 var(--mono); }
th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--line); white-space: nowrap; max-width: 280px; overflow: hidden; text-overflow: ellipsis; vertical-align: top; }
th { background: #faf8f6; font-weight: 500; color: var(--muted); position: sticky; top: 0; }
tr:hover td { background: #fcfbfa; }
td.act { text-align: right; }
.empty { padding: 32px; text-align: center; color: var(--muted); }
.panel { background: var(--paper); border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin-bottom: 16px; }
.panel textarea { min-height: 120px; }
.row { display: flex; gap: 8px; margin-top: 10px; }
.err { color: #b33600; font: 12.5px var(--mono); margin-top: 8px; white-space: pre-wrap; }
pre { background: var(--sand); border-radius: 8px; padding: 12px; font: 12.5px/1.5 var(--mono); overflow: auto; margin: 10px 0 0; }
.fn { display: flex; gap: 8px; align-items: center; justify-content: space-between; width: 100%; text-align: left; margin-bottom: 6px; }
.fn[aria-pressed=true] { border-color: var(--ink); background: var(--sand); }
.tag { font: 11px var(--mono); padding: 1px 8px; border-radius: 99px; background: var(--sand); color: var(--muted); }
.login { max-width: 380px; margin: 18vh auto; }
.chips { display: flex; gap: 6px; flex-wrap: wrap; }
.chip { border-radius: 99px; padding: 4px 12px; font-size: 13px; }
.chip[aria-pressed=true] { background: var(--ink); color: #fff; border-color: var(--ink); }
.state { font: 11px var(--mono); padding: 1px 8px; border-radius: 99px; background: var(--sand); }
.state.failed { background: #fff1ec; color: #b33600; }
.state.success { background: #ecf8ef; color: #15803d; }
.state.pending, .state.inProgress { background: #fff7e6; color: #b45309; }
@media (max-width: 760px) { .app { grid-template-columns: 1fr; } aside { border-right: 0; border-bottom: 1px solid var(--line); } }
</style>
</head>
<body>
<div id="root"></div>
<script>
const $ = (tag, props = {}, ...kids) => { const el = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (k === "on") for (const [e, f] of Object.entries(v)) el.addEventListener(e, f); else if (k === "text") el.textContent = v; else el.setAttribute(k, v); } for (const c of kids.flat()) if (c != null) el.append(c); return el; };
const root = document.getElementById("root");
let key = sessionStorage.getItem("enterprised-admin-key") || "";
// Works at /admin, or behind a proxy at /anything/admin (the Enterprised app adds the key itself there).
const BASE = (location.pathname.lastIndexOf("/admin") >= 0 ? location.pathname.slice(0, location.pathname.lastIndexOf("/admin")) : "") + "/admin/api/";

async function api(path, opts = {}) {
	const res = await fetch(BASE + path, { ...opts, headers: { "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}) } });
	const body = await res.json().catch(() => ({ error: "Bad response" }));
	if (res.status === 401) { key = ""; sessionStorage.removeItem("enterprised-admin-key"); login(path === "tables" && !opts.method ? "" : "That key did not work."); throw new Error("Wrong admin key"); }
	if (!res.ok) throw new Error(body.error || "Request failed");
	return body;
}
const show = (v) => typeof v === "string" ? v : JSON.stringify(v);
const parse = (text) => { try { return [JSON.parse(text || "{}"), null]; } catch (e) { return [null, "That is not valid JSON: " + e.message]; } };

function login(message) {
	const input = $("input", { type: "password", placeholder: "Admin key", autocomplete: "current-password" });
	const form = $("form", { class: "panel login", on: { submit: (e) => { e.preventDefault(); key = input.value.trim(); sessionStorage.setItem("enterprised-admin-key", key); authLive(); route(); } } },
		$("h1", { text: "Admin" }), $("p", { class: "sub", text: "Enter the ADMIN_KEY you set for this project." }), input,
		message ? $("p", { class: "err", text: message }) : null,
		$("div", { class: "row" }, $("button", { class: "primary", type: "submit", text: "Open" })));
	root.replaceChildren(form); input.focus();
}

async function route() {
	let tables, fns, specs;
	try { [tables, fns, specs] = await Promise.all([api("tables"), api("functions"), api("schema")]); } catch (e) { if (e.message !== "Wrong admin key") root.replaceChildren($("p", { class: "err login", text: e.message })); return; }
	const hash = location.hash.slice(1) || (tables[0] ? "/data/" + tables[0].name : "/new-table");
	const nav = $("nav", {}, $("div", { class: "label", text: "Data" }),
		tables.map((t) => $("a", { href: "#/data/" + encodeURIComponent(t.name), "aria-current": hash === "/data/" + t.name ? "page" : "false" }, $("span", { text: t.name }), $("small", { text: String(t.count) }))),
		$("a", { href: "#/new-table", "aria-current": hash === "/new-table" ? "page" : "false" }, $("span", { text: "+ New table" })),
		$("div", { class: "label", text: "Functions" }),
		$("a", { href: "#/functions", "aria-current": hash === "/functions" ? "page" : "false" }, $("span", { text: "Run a function" }), $("small", { text: String(fns.length) })),
		$("a", { href: "#/jobs", "aria-current": hash === "/jobs" ? "page" : "false" }, $("span", { text: "Scheduled jobs" })),
		$("a", { href: "#/logs", "aria-current": hash === "/logs" ? "page" : "false" }, $("span", { text: "Logs" })),
		$("div", { class: "label", text: "Project" }),
		$("a", { href: "#/files", "aria-current": hash === "/files" ? "page" : "false" }, $("span", { text: "Files" })),
		$("a", { href: "#/env", "aria-current": hash === "/env" ? "page" : "false" }, $("span", { text: "Environment variables" })),
		$("a", { href: "#/settings", "aria-current": hash === "/settings" ? "page" : "false" }, $("span", { text: "Sign-in and access" })));
	const main = $("main");
	root.replaceChildren($("div", { class: "app" }, $("aside", {}, $("div", { class: "brand" }, $("i"), "Enterprised admin"), nav), main));
	if (hash.startsWith("/data/")) { const name = decodeURIComponent(hash.slice(6)); dataPage(main, tables.find((t) => t.name === name), specs.find((t) => t.name === name)); }
	else if (hash.startsWith("/table/")) tablePage(main, specs.find((t) => t.name === decodeURIComponent(hash.slice(7))), tables);
	else if (hash === "/new-table") tablePage(main, null, tables);
	else if (hash === "/settings") settingsPage(main, tables);
	else if (hash === "/jobs") jobsPage(main);
	else if (hash === "/logs") logsPage(main);
	else if (hash === "/files") filesPage(main);
	else if (hash === "/env") envPage(main);
	else functionsPage(main, fns);
}

async function dataPage(main, table, spec) {
	if (!table) return main.append($("p", { class: "empty", text: "No such table." }));
	const filter = $("input", { placeholder: "Filter rows", type: "search" });
	const error = $("p", { class: "err" });
	const editor = $("textarea", { spellcheck: "false" });
	let editing = null;
	const form = $("div", { class: "panel", hidden: "" }, $("strong", { text: "" }), editor, error,
		$("div", { class: "row" },
			$("button", { class: "primary", text: "Save", on: { click: save } }),
			$("button", { text: "Cancel", on: { click: () => form.setAttribute("hidden", "") } })));
	const title = form.firstChild;
	const card = $("div", { class: "card" });
	main.append($("h1", { text: table.name }), $("p", { class: "sub", text: table.count + " documents" + (table.inSchema ? "" : " · not in the schema") }),
		$("div", { class: "bar" }, filter, table.inSchema ? $("button", { class: "primary", text: "Add document", on: { click: () => open(null) } }) : null,
			spec && !spec.fromCode ? $("a", { href: "#/table/" + encodeURIComponent(table.name) }, $("button", { text: "Edit fields" })) : null), form, card);

	function open(doc) {
		editing = doc; error.textContent = "";
		title.textContent = doc ? "Edit " + doc._id : "New document in " + table.name;
		const body = doc ? Object.fromEntries(Object.entries(doc).filter(([k]) => !k.startsWith("_"))) : Object.fromEntries(table.fields.map((f) => [f, null]));
		editor.value = JSON.stringify(body, null, 2);
		form.removeAttribute("hidden"); editor.focus();
	}
	async function save() {
		const [value, bad] = parse(editor.value);
		if (bad) return (error.textContent = bad);
		try {
			if (editing) await api("documents", { method: "PATCH", body: JSON.stringify({ id: editing._id, fields: value }) });
			else await api("documents", { method: "POST", body: JSON.stringify({ table: table.name, value }) });
			form.setAttribute("hidden", ""); route();
		} catch (e) { error.textContent = e.message; }
	}
	async function remove(doc) {
		if (!confirm("Delete " + doc._id + "? This cannot be undone.")) return;
		try { await api("documents", { method: "DELETE", body: JSON.stringify({ id: doc._id }) }); route(); } catch (e) { alert(e.message); }
	}

	const docs = await api("documents?table=" + encodeURIComponent(table.name));
	const cols = ["_id", ...new Set([...table.fields, ...docs.flatMap((d) => Object.keys(d).filter((k) => !k.startsWith("_")))]), "_creationTime"];
	const draw = () => {
		const q = filter.value.toLowerCase();
		const rows = docs.filter((d) => !q || JSON.stringify(d).toLowerCase().includes(q));
		if (!rows.length) return card.replaceChildren($("p", { class: "empty", text: docs.length ? "No rows match the filter." : "No documents yet." }));
		card.replaceChildren($("table", {}, $("thead", {}, $("tr", {}, cols.map((c) => $("th", { text: c })), $("th"))),
			$("tbody", {}, rows.map((d) => $("tr", {}, cols.map((c) => $("td", { title: show(d[c] ?? ""), text: c === "_creationTime" ? new Date(d[c]).toLocaleString() : show(d[c] ?? "") })),
				$("td", { class: "act" }, $("button", { text: "Edit", on: { click: () => open(d) } }), " ", $("button", { class: "danger", text: "Delete", on: { click: () => remove(d) } })))))));
	};
	filter.addEventListener("input", draw); draw();
}

const TYPES = [["string", "Text"], ["number", "Number"], ["boolean", "Yes / No"], ["list", "List"], ["id", "Link to"], ["any", "Anything"]];
function tablePage(main, spec, tables) {
	const editing = !!spec;
	const name = $("input", { placeholder: "table_name, e.g. leads", value: spec?.name ?? "" });
	if (editing) name.setAttribute("disabled", "");
	const rows = Object.entries(spec?.fields ?? { name: { type: "string" } }).map(([n, f]) => ({ name: n, ...f }));
	const list = $("div");
	const error = $("p", { class: "err" });
	const draw = () => list.replaceChildren(...rows.map((r, i) => {
		const fname = $("input", { value: r.name, placeholder: "field_name", style: "max-width:200px", on: { input: (e) => (r.name = e.target.value) } });
		const types = $("div", { style: "display:flex;gap:4px;flex-wrap:wrap" }, TYPES.map(([t, label]) => $("button", { class: "fn", style: "width:auto;margin:0", "aria-pressed": String(r.type === t), text: label, on: { click: () => { r.type = t; draw(); } } })));
		const target = r.type === "id" ? $("input", { value: r.table ?? "", placeholder: "which table", style: "max-width:160px", on: { input: (e) => (r.table = e.target.value) } }) : null;
		const opt = $("label", { style: "display:flex;gap:6px;align-items:center;white-space:nowrap" }, $("input", { type: "checkbox", style: "width:auto", ...(r.optional ? { checked: "" } : {}), on: { change: (e) => (r.optional = e.target.checked) } }), "Optional");
		return $("div", { class: "panel", style: "display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px;margin-bottom:8px" }, fname, types, target, opt,
			$("button", { class: "danger", text: "Remove", on: { click: () => { rows.splice(i, 1); draw(); } } }));
	}));
	draw();
	async function save() {
		const fields = Object.fromEntries(rows.filter((r) => r.name.trim()).map((r) => [r.name.trim(), { type: r.type, ...(r.optional ? { optional: true } : {}), ...(r.type === "id" ? { table: (r.table || "").trim() } : {}) }]));
		try { await api("schema", { method: "POST", body: JSON.stringify({ table: name.value.trim(), fields }) }); location.hash = "/data/" + encodeURIComponent(name.value.trim()); route(); }
		catch (e) { error.textContent = e.message; }
	}
	async function drop() {
		if (!confirm("Delete the table " + spec.name + "? It must be empty.")) return;
		try { await api("schema", { method: "DELETE", body: JSON.stringify({ table: spec.name }) }); location.hash = ""; route(); } catch (e) { error.textContent = e.message; }
	}
	main.append($("h1", { text: editing ? "Fields of " + spec.name : "New table" }),
		$("p", { class: "sub", text: editing ? "Changes that would break documents already in the table are refused." : "A table holds documents with the same fields, like a sheet with columns." }),
		editing ? null : $("div", { class: "panel" }, $("strong", { text: "Table name" }), name),
		list, error,
		$("div", { class: "row" }, $("button", { text: "+ Add field", on: { click: () => { rows.push({ name: "", type: "string" }); draw(); } } }),
			$("button", { class: "primary", text: editing ? "Save fields" : "Create table", on: { click: save } }),
			editing ? $("button", { class: "danger", text: "Delete table", on: { click: drop } }) : null));
}

// Sign-in providers (whose tokens the public API accepts) and which tables anyone may read with _list and _get.
async function settingsPage(main, tables) {
	let s;
	try { s = await api("settings"); } catch (e) { return main.append($("p", { class: "err", text: e.message })); }
	const providers = s.providers.map((p) => ({ ...p }));
	const pub = new Set(s.publicTables);
	const list = $("div");
	const error = $("p", { class: "err" });
	const saved = $("p", { class: "sub", style: "margin:8px 0 0" });
	const draw = () => list.replaceChildren(...providers.map((p, i) => $("div", { class: "panel", style: "display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:12px;margin-bottom:8px" },
		$("input", { value: p.issuer, placeholder: "Issuer, e.g. https://your-app.clerk.accounts.dev", style: "flex:2;min-width:240px", on: { input: (e) => (p.issuer = e.target.value) } }),
		$("input", { value: p.audience, placeholder: "Audience (your app's client ID)", style: "flex:1;min-width:180px", on: { input: (e) => (p.audience = e.target.value) } }),
		$("button", { class: "danger", text: "Remove", on: { click: () => { providers.splice(i, 1); draw(); } } }))));
	draw();
	const boxes = tables.map((t) => $("label", { style: "display:flex;gap:8px;align-items:center;padding:6px 0" },
		$("input", { type: "checkbox", style: "width:auto", ...(pub.has(t.name) ? { checked: "" } : {}), on: { change: (e) => (e.target.checked ? pub.add(t.name) : pub.delete(t.name)) } }),
		$("span", { text: t.name })));
	async function save() {
		error.textContent = ""; saved.textContent = "";
		try {
			const r = await api("settings", { method: "POST", body: JSON.stringify({ providers: providers.filter((p) => p.issuer.trim() || p.audience.trim()), publicTables: [...pub] }) });
			providers.splice(0, providers.length, ...r.providers); draw(); saved.textContent = "Saved.";
		} catch (e) { error.textContent = e.message; }
	}
	main.append($("h1", { text: "Sign-in and access" }),
		$("p", { class: "sub", text: "Who your app's users are, and what anyone can read without a function." }),
		$("div", { class: "panel" }, $("strong", { text: "Sign-in providers" }),
			$("p", { class: "sub", style: "margin:4px 0 12px", text: "Hosted on Enterprised, db.auth gives your app built-in sign-in by emailed code, with no provider. To use your own instead, add a provider such as Clerk, Auth0, Google or Firebase: your app sends their ID token. Either way, functions read the user with ctx.auth.getUserIdentity()." }),
			s.providersFromCode.length ? $("p", { class: "sub", text: "Also set in code: " + s.providersFromCode.map((p) => p.issuer).join(", ") }) : null,
			list, $("button", { text: "+ Add provider", on: { click: () => { providers.push({ issuer: "", audience: "" }); draw(); } } })),
		$("div", { class: "panel" }, $("strong", { text: "Public tables" }),
			$("p", { class: "sub", style: "margin:4px 0 8px", text: "Anyone with your project's address can read these with the built-in _list and _get. Leave a table unticked to keep it to you and your functions." }),
			tables.length ? boxes : $("p", { class: "sub", text: "No tables yet." })),
		error, $("div", { class: "row" }, $("button", { class: "primary", text: "Save", on: { click: save } })), saved);
}

function functionsPage(main, fns) {
	const args = $("textarea", { spellcheck: "false" }); args.value = "{}";
	const out = $("div");
	let picked = fns[0];
	const filter = $("input", { placeholder: "Filter functions", type: "search" });
	const list = $("div");
	const draw = () => list.replaceChildren(...fns.filter((f) => f.name.toLowerCase().includes(filter.value.toLowerCase())).map((f) =>
		$("button", { class: "fn", "aria-pressed": String(f === picked), on: { click: () => { picked = f; draw(); } } }, $("span", { text: f.name }), $("span", { class: "tag", text: (f.internal ? "internal " : "") + f.kind }))));
	filter.addEventListener("input", draw); draw();
	async function run() {
		if (!picked) return;
		const [value, bad] = parse(args.value);
		if (bad) return out.replaceChildren($("p", { class: "err", text: bad }));
		try { const r = await api("run", { method: "POST", body: JSON.stringify({ name: picked.name, args: value }) }); out.replaceChildren($("pre", { text: JSON.stringify(r.value, null, 2) })); }
		catch (e) { out.replaceChildren($("p", { class: "err", text: e.message })); }
	}
	main.append($("h1", { text: "Run a function" }), $("p", { class: "sub", text: "Mutations change real data." }),
		fns.length ? $("div", { style: "display:grid;grid-template-columns:260px 1fr;gap:16px" },
			$("div", {}, filter, $("div", { style: "margin-top:10px" }, list)),
			$("div", { class: "panel" }, $("strong", { text: "Arguments (JSON)" }), args, $("div", { class: "row" }, $("button", { class: "primary", text: "Run", on: { click: run } })), out))
		: $("p", { class: "empty", text: "This project has no functions yet." }));
}

// A list page: a search box, filter chips, and a table drawn from rows. chips: [label, (row) => boolean].
function listPage(main, { title, sub, rows, cols, chips = [], actions, empty }) {
	const search = $("input", { type: "search", placeholder: "Filter" });
	let chip = 0;
	const chipBar = $("div", { class: "chips" });
	const card = $("div", { class: "card" });
	const draw = () => {
		chipBar.replaceChildren(...chips.map(([label], i) => $("button", { class: "chip", "aria-pressed": String(i === chip), text: label, on: { click: () => { chip = i; draw(); } } })));
		const q = search.value.toLowerCase();
		const shown = rows.filter((r) => (!chips.length || chips[chip][1](r)) && (!q || JSON.stringify(r).toLowerCase().includes(q)));
		if (!shown.length) return card.replaceChildren($("p", { class: "empty", text: rows.length ? "Nothing matches the filter." : empty }));
		card.replaceChildren($("table", {}, $("thead", {}, $("tr", {}, cols.map(([h]) => $("th", { text: h })), actions ? $("th") : null)),
			$("tbody", {}, shown.map((r) => $("tr", {}, cols.map(([, cell]) => { const v = cell(r); return $("td", {}, v instanceof Node ? v : $("span", { title: show(v ?? ""), text: show(v ?? "") })); }), actions ? $("td", { class: "act" }, actions(r)) : null)))));
	};
	search.addEventListener("input", draw);
	main.append($("h1", { text: title }), $("p", { class: "sub", text: sub }), $("div", { class: "bar" }, search, chipBar), card);
	draw();
}
const when = (ms) => (ms ? new Date(ms).toLocaleString() : "");
const state = (s) => $("span", { class: "state " + s, text: s });
const remove = (path, id, ask) => async () => {
	if (ask && !confirm(ask)) return;
	try { await api(path, { method: "DELETE", body: JSON.stringify({ id }) }); route(); } catch (e) { alert(e.message); }
};

async function jobsPage(main) {
	let r;
	try { r = await api("jobs"); } catch (e) { return main.append($("p", { class: "err", text: e.message })); }
	if (r.crons.length) main.append($("div", { class: "panel" }, $("strong", { text: "Cron jobs (times in UTC)" }),
		$("pre", { text: r.crons.map((c) => c.name + "  →  " + c.fn + "  (" + c.schedule + ")").join(String.fromCharCode(10)) })));
	listPage(main, { title: "Scheduled jobs", sub: "Functions planned with ctx.scheduler, and each cron run. Finished jobs are kept for 7 days.",
		rows: r.jobs, empty: "Nothing scheduled yet.",
		chips: [["All", () => true], ["Waiting", (j) => j.state === "pending" || j.state === "inProgress"], ["Failed", (j) => j.state === "failed"], ["Done", (j) => j.state === "success"]],
		cols: [["When", (j) => when(j.at)], ["Function", (j) => j.name + (j.cron ? "  (cron: " + j.cron + ")" : "")], ["State", (j) => state(j.state)], ["Arguments", (j) => j.args], ["Error", (j) => j.error]],
		actions: (j) => j.state === "pending" ? $("button", { class: "danger", text: "Cancel", on: { click: remove("jobs", j.id) } }) : null });
}

async function logsPage(main) {
	let rows;
	try { rows = await api("logs"); } catch (e) { return main.append($("p", { class: "err", text: e.message })); }
	listPage(main, { title: "Logs", sub: "The last 1000 function runs. Successful queries are listed only since the project last started. console.log output goes to Cloudflare's Workers logs.",
		rows, empty: "No function has run yet.",
		chips: [["All", () => true], ["Errors", (l) => l.error !== undefined], ["Queries", (l) => l.kind === "query"], ["Mutations", (l) => l.kind === "mutation"], ["Actions", (l) => l.kind === "action" || l.kind === "http"]],
		cols: [["When", (l) => when(l.at)], ["Function", (l) => l.name], ["Kind", (l) => l.kind], ["Took", (l) => l.ms + " ms"], ["Result", (l) => l.error === undefined ? state("success") : $("span", { class: "err", style: "margin:0", text: l.error })]] });
}

async function filesPage(main) {
	let rows;
	try { rows = await api("files"); } catch (e) { return main.append($("p", { class: "err", text: e.message })); }
	const size = (n) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
	listPage(main, { title: "Files", sub: "Files stored with ctx.storage, kept in your R2 bucket. Anyone with a file's link can download it.",
		rows, empty: "No files yet.",
		chips: [["All", () => true], ["Images", (f) => (f.contentType || "").startsWith("image/")], ["Other", (f) => !(f.contentType || "").startsWith("image/")]],
		cols: [["File", (f) => $("a", { href: f.url, target: "_blank", rel: "noopener", text: f._id })], ["Type", (f) => f.contentType], ["Size", (f) => size(f.size)], ["Added", (f) => when(f._creationTime)]],
		actions: (f) => $("button", { class: "danger", text: "Delete", on: { click: remove("files", f._id, "Delete " + f._id + "? Links to it stop working.") } }) });
}

async function envPage(main) {
	let r;
	try { r = await api("env"); } catch (e) { return main.append($("p", { class: "err", text: e.message })); }
	const rows = Object.entries(r.values).map(([name, value]) => ({ name, value }));
	const list = $("div");
	const error = $("p", { class: "err" });
	const saved = $("p", { class: "sub", style: "margin:8px 0 0" });
	const draw = () => list.replaceChildren(...rows.map((row, i) => $("div", { class: "panel", style: "display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:12px;margin-bottom:8px" },
		$("input", { value: row.name, placeholder: "NAME", style: "flex:1;min-width:160px", on: { input: (e) => (row.name = e.target.value) } }),
		$("input", { value: row.value, placeholder: "value", type: "password", style: "flex:2;min-width:220px", on: { input: (e) => (row.value = e.target.value), focus: (e) => (e.target.type = "text"), blur: (e) => (e.target.type = "password") } }),
		$("button", { class: "danger", text: "Remove", on: { click: () => { rows.splice(i, 1); draw(); } } }))));
	draw();
	async function save() {
		error.textContent = ""; saved.textContent = "";
		try { await api("env", { method: "POST", body: JSON.stringify({ values: Object.fromEntries(rows.filter((x) => x.name.trim()).map((x) => [x.name.trim(), x.value])) }) }); saved.textContent = "Saved. Functions see the new values from their next run."; }
		catch (e) { error.textContent = e.message; }
	}
	main.append($("h1", { text: "Environment variables" }),
		$("p", { class: "sub", text: "Values your functions read from ctx.env, such as API keys. Only you and your functions see them, never your app's users." }),
		r.fromWorker.length ? $("p", { class: "sub", text: "Also set on the worker (wrangler vars and secrets): " + r.fromWorker.join(", ") + ". A value here with the same name wins." }) : null,
		list, $("div", { class: "row" }, $("button", { text: "+ Add variable", on: { click: () => { rows.push({ name: "", value: "" }); draw(); } } }), $("button", { class: "primary", text: "Save", on: { click: save } })), error, saved);
}

// Live: the project says when a commit changes data; the data, jobs, logs and files pages reload, unless you're typing
// or have a dialog open (then they reload when you leave the field).
let sock, liveTimer;
const authLive = () => { if (key && sock && sock.readyState === 1) sock.send(JSON.stringify({ type: "auth", key })); };
function live() {
	sock = new WebSocket(location.origin.replace(/^http/, "ws") + BASE + "live");
	sock.onopen = authLive;
	sock.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "changed") { clearTimeout(liveTimer); liveTimer = setTimeout(refresh, 250); } };
	sock.onclose = () => setTimeout(live, 3000);
}
function refresh() {
	const page = location.hash.slice(1) || "/data/";
	if (!["/data/", "/jobs", "/logs", "/files"].some((p) => page.startsWith(p))) return;
	const el = document.activeElement;
	if ((el && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) || document.querySelector("dialog[open]")) { addEventListener("focusout", () => setTimeout(refresh, 0), { once: true }); return; }
	route();
}
addEventListener("hashchange", route);
route();
live();
</script>
</body>
</html>`;
