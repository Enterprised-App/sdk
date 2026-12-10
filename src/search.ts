// Helpers for full-text search (SQLite FTS5, built into Durable Objects) and vector search (cosine similarity over
// vectors stored next to the documents). The engine keeps both in step with every committed write.

export type SearchIndexDef = { searchField: string; filterFields: readonly string[] };
export type VectorIndexDef = { vectorField: string; dimensions: number; filterFields: readonly string[] };

/** FTS5 table for one search index. The field is in the name, so changing it rebuilds the index. */
export const ftsName = (table: string, index: string, field: string) => `_fts_${table}__${index}__${field}`;
export const vecName = (table: string, index: string, def: VectorIndexDef) => `_vec_${table}__${index}__${def.vectorField}_${def.dimensions}`;

export const MAX_TERMS = 16;
/** Words in a search string, lower-cased, as FTS5's unicode61 tokenizer splits them (diacritics aside). */
export const termsOf = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** Any word may match; the last one also matches as a prefix, so results appear while someone is still typing. */
export function matchQuery(terms: string[]) {
	return terms.map((t, i) => `"${t}"${i === terms.length - 1 ? "*" : ""}`).join(" OR ");
}

/** The same rule in JavaScript, for documents written in the current mutation (not yet in the FTS table). */
export function textMatches(text: unknown, terms: string[]) {
	if (typeof text !== "string" || !terms.length) return false;
	const words = termsOf(text);
	const last = terms.length - 1;
	return terms.some((t, i) => words.some((w) => (i === last ? w.startsWith(t) : w === t)));
}

/** A unit-length copy, so a dot product is the cosine similarity. Null for an all-zero vector. */
export function normalize(v: readonly number[] | Float32Array): Float32Array | null {
	let sum = 0;
	for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
	if (!(sum > 0)) return null;
	const n = Math.sqrt(sum), out = new Float32Array(v.length);
	for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
	return out;
}

/** SQLite gives BLOBs back as an ArrayBuffer (Durable Objects) or a Uint8Array (node:sqlite). */
export function toF32(blob: unknown): Float32Array {
	if (blob instanceof ArrayBuffer) return new Float32Array(blob);
	const u = blob as Uint8Array;
	return new Float32Array(u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength));
}

export function dot(a: Float32Array, b: Float32Array) {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * b[i];
	return s;
}

export function checkVector(value: unknown, dims: number, where: string) {
	if (value === undefined) return;
	if (!Array.isArray(value) || value.length !== dims || !value.every((x) => typeof x === "number" && Number.isFinite(x)))
		throw new Error(`${where} must be a list of ${dims} numbers`);
}
