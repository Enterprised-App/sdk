// A line diff for the chat: what the assistant changed in a file, as hunks with a little context around each change.
// No dependencies. The middle of the file (after the shared start and end are trimmed) is diffed with an LCS table.
export type DiffLine = { kind: " " | "+" | "-" | "@"; text: string };
type Op = { kind: " " | "+" | "-"; text: string; a: number; b: number };

const lines = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));
const MAX_CELLS = 4_000_000; // ponytail: beyond this the middle is shown as one block removed and one added; add Myers if that matters

function ops(before: string, after: string): Op[] {
	const a = lines(before), b = lines(after);
	let s = 0;
	while (s < a.length && s < b.length && a[s] === b[s]) s++;
	let ea = a.length, eb = b.length;
	while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
	const out: Op[] = [];
	for (let i = 0; i < s; i++) out.push({ kind: " ", text: a[i], a: i, b: i });
	const x = a.slice(s, ea), y = b.slice(s, eb);
	if (x.length * y.length > MAX_CELLS) {
		x.forEach((t, i) => out.push({ kind: "-", text: t, a: s + i, b: s }));
		y.forEach((t, i) => out.push({ kind: "+", text: t, a: ea, b: s + i }));
	} else {
		const w = y.length + 1, t = new Uint32Array((x.length + 1) * w); // t[i*w+j]: longest common run of x[i..] and y[j..]
		for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--)
			t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
		let i = 0, j = 0;
		while (i < x.length || j < y.length) {
			if (i < x.length && j < y.length && x[i] === y[j]) { out.push({ kind: " ", text: x[i], a: s + i, b: s + j }); i++; j++; }
			else if (i < x.length && (j === y.length || t[(i + 1) * w + j] >= t[i * w + j + 1])) { out.push({ kind: "-", text: x[i], a: s + i, b: s + j }); i++; }
			else { out.push({ kind: "+", text: y[j], a: s + i, b: s + j }); j++; }
		}
	}
	for (let k = 0; ea + k < a.length; k++) out.push({ kind: " ", text: a[ea + k], a: ea + k, b: eb + k });
	return out;
}

/** Changed lines with `context` unchanged lines around them; each hunk starts with an "@" line like "@@ -12,5 +12,7 @@". Empty when nothing changed. */
export function diffLines(before: string, after: string, context = 2): DiffLine[] {
	const all = ops(before, after);
	const changed = all.flatMap((o, i) => (o.kind === " " ? [] : [i]));
	const result: DiffLine[] = [];
	let k = 0;
	while (k < changed.length) {
		let from = Math.max(0, changed[k] - context), to = Math.min(all.length - 1, changed[k] + context);
		while (k + 1 < changed.length && changed[k + 1] - context <= to + 1) { k++; to = Math.min(all.length - 1, changed[k] + context); }
		k++;
		const hunk = all.slice(from, to + 1);
		const old = hunk.filter((o) => o.kind !== "+").length, now = hunk.filter((o) => o.kind !== "-").length;
		result.push({ kind: "@", text: `@@ -${old ? hunk[0].a + 1 : hunk[0].a},${old} +${now ? hunk[0].b + 1 : hunk[0].b},${now} @@` });
		for (const o of hunk) result.push({ kind: o.kind, text: o.text });
	}
	return result;
}

export const diffStats = (d: DiffLine[]) => ({ added: d.filter((l) => l.kind === "+").length, removed: d.filter((l) => l.kind === "-").length });
