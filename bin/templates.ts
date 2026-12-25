// `enterprised init --template <name>`: copies a starter from templates/<name>/ into the current folder.
// The folder mirrors what you get (enterprised/, web/, AGENTS.md...). A file named `gitignore` becomes `.gitignore`,
// because npm drops real .gitignore files from packages.
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

export const TEMPLATES = ["basic", "social"];

/** templates/ sits next to bin/ when run from source and two levels up from dist/bin/. */
function templatesDir() {
	for (let d = dirname(fileURLToPath(import.meta.url)), i = 0; i < 3; i++, d = dirname(d)) if (existsSync(join(d, "templates"))) return join(d, "templates");
	throw new Error("the templates folder is missing from this install");
}

function files(dir: string, base = ""): string[] {
	return readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(dir, join(base, e.name)) : [join(base, e.name)]));
}

/** Returns the lines to print. Throws (with a plain message) rather than overwrite anything. */
export function initTemplate(name: string): string[] {
	if (!TEMPLATES.includes(name) || name === "basic") throw new Error(`unknown template "${name}". Choose one of: ${TEMPLATES.join(", ")}`);
	const from = join(templatesDir(), name);
	const list = files(from).map((f) => [f, f.replace(/(^|[\\/])gitignore$/, "$1.gitignore")] as const);
	const clash = list.filter(([, to]) => existsSync(to)).map(([, to]) => to);
	if (clash.length) throw new Error(`these files already exist, so nothing was written: ${clash.join(", ")}`);
	for (const [f, to] of list) {
		mkdirSync(dirname(to) === "." ? "." : dirname(to), { recursive: true });
		copyFileSync(join(from, f), to);
	}
	writeFileSync(join("enterprised", ".dev.vars"), `ADMIN_KEY=${randomBytes(18).toString("base64url")}\n`);
	return [`Created the ${name} template: ${list.length} files (enterprised/ is the backend, web/ the app, AGENTS.md says how it fits together).`,
		"Next: npm i enterprised-sdk wrangler && (cd web && npm i), then npx enterprised dev and, in another terminal, cd web && npm run dev",
		"Keep enterprised/.dev.vars out of git: it holds your local admin key."];
}
