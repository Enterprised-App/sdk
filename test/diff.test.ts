import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines, diffStats } from "../bin/diff.ts";

const show = (d: ReturnType<typeof diffLines>) => d.map((l) => (l.kind === "@" ? l.text : l.kind + l.text));

test("one changed line, with its neighbours as context", () => {
	assert.deepEqual(show(diffLines("a\nb\nc\nd\ne\n", "a\nb\nX\nd\ne\n")), ["@@ -1,5 +1,5 @@", " a", " b", "-c", "+X", " d", " e"]);
});

test("a new file is all additions and a deleted file all removals", () => {
	assert.deepEqual(show(diffLines("", "x\ny")), ["@@ -0,0 +1,2 @@", "+x", "+y"]);
	assert.deepEqual(show(diffLines("x\ny", "")), ["@@ -1,2 +0,0 @@", "-x", "-y"]);
	assert.deepEqual(diffStats(diffLines("x\ny", "")), { added: 0, removed: 2 });
});

test("far apart changes make two hunks, and no change makes none", () => {
	const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
	const after = before.replace("l1\n", "L1\n").replace("l18", "L18");
	assert.equal(diffLines(before, after).filter((l) => l.kind === "@").length, 2);
	assert.deepEqual(diffLines(before, before), []);
});

test("an inserted line in the middle does not mark everything after it as changed", () => {
	assert.deepEqual(diffStats(diffLines("a\nb\nc\nd", "a\nb\nNEW\nc\nd")), { added: 1, removed: 0 });
});
