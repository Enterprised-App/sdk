import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findSiteDir, readSite, siteName } from "../bin/site.ts";

const project = (files: Record<string, string>) => {
	const dir = mkdtempSync(join(tmpdir(), "ent-site-"));
	for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
	return dir;
};

test("the build folder is found by its index.html, in the order dist, build, out", () => {
	assert.equal(findSiteDir(project({ "dist/index.html": "x", "build/index.html": "y" })), "dist");
	assert.equal(findSiteDir(project({ "out/index.html": "x" })), "out");
	assert.equal(findSiteDir(project({ "dist/other.html": "x" })), null);
	assert.equal(findSiteDir(project({ "www/index.html": "x" }), "www"), "www");
	assert.equal(findSiteDir(project({ "www/other.html": "x" }), "www"), null);
});

test("the site is named after package.json without its scope, else its folder", () => {
	assert.equal(siteName(project({ "package.json": '{"name":"@acme/my-astro-site"}' })), "my-astro-site");
	assert.equal(siteName(project({ "package.json": '{"name":"blog"}' }), "other"), "other");
	assert.match(siteName(project({})), /^ent-site-/);
});

test("every file is sent as base64, nested paths use slashes, and dot-files stay home", () => {
	const dir = project({ "index.html": "<h1>hi</h1>", "about/index.html": "about", "_astro/a.css": "a{}", ".env": "SECRET", ".git/config": "x" });
	const files = readSite(dir);
	assert.deepEqual(files.map((f) => f.path).sort(), ["_astro/a.css", "about/index.html", "index.html"]);
	assert.equal(Buffer.from(files.find((f) => f.path === "index.html")!.content, "base64").toString(), "<h1>hi</h1>");
	assert.ok(files.every((f) => f.encoding === "base64"));
});
