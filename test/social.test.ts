// The social template's functions: who may change what, and the abuse limits. Runs the template's own files.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Engine, type FileStore, type Sql } from "../src/engine.ts";

// The template imports "enterprised-sdk" and "./schema", as an app does (a bundler fills those in); here that means this repo's source and a .ts suffix.
registerHooks({ resolve: (s, ctx, next) => next(s === "enterprised-sdk" ? new URL("../src/index.ts", import.meta.url).href : /^\.\/\w+$/.test(s) ? s + ".ts" : s, ctx) });
const functions = await import("../templates/social/enterprised/functions.ts");
const schema = (await import("../templates/social/enterprised/schema.ts")).default;

const files = new Map<string, Blob>();
const store: FileStore = {
	async put(k, b, type) { const blob = new Blob([b as Blob], { type: type ?? "" }); files.set(k, blob); return { size: blob.size }; },
	async get(k) { return files.get(k) ?? null; },
	async delete(k) { files.delete(k); },
};
function app() {
	const db = new DatabaseSync(":memory:");
	const sql: Sql = {
		exec: (q, ...b) => db.prepare(q).all(...(b as never[])) as Record<string, unknown>[],
		transaction(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
	};
	const e = new Engine(sql, schema, functions, { files: store });
	e.setOrigin("https://p.example");
	return e;
}
const user = (n: string) => ({ identity: { subject: n, issuer: "https://i", tokenIdentifier: `https://i|${n}`, email: `${n}@x.in` } });
const asha = user("asha"), ravi = user("ravi"), nobody = { identity: null };
type Post = { _id: string; text: string; likeCount: number; commentCount: number; likedByMe: boolean; imageUrl: string | null };

async function setup() {
	const e = app();
	await e.mutation("createProfile", { handle: "Asha_K", name: "Asha" }, asha);
	await e.mutation("createProfile", { handle: "ravi", name: "Ravi" }, ravi);
	return e;
}

test("signed-out callers can read nothing private and change nothing", async () => {
	const e = await setup();
	for (const [fn, args] of [["createPost", { text: "hi" }], ["follow", { handle: "ravi" }], ["uploadUrl", {}], ["markRead", {}], ["createProfile", { handle: "abc", name: "A" }]] as const)
		await assert.rejects(e.mutation(fn, args, nobody), /Sign in first/, fn);
	assert.deepEqual(await e.query("feed", {}, nobody), []);
	assert.equal(await e.query("me", {}, nobody), null);
});

test("profiles: handle rules, one per person, handles are unique", async () => {
	const e = await setup();
	assert.equal(((await e.query("me", {}, asha)) as { handle: string }).handle, "asha_k");
	await assert.rejects(e.mutation("createProfile", { handle: "other", name: "A" }, asha), /already have a profile/);
	await assert.rejects(e.mutation("createProfile", { handle: "RAVI", name: "A" }, user("x")), /taken/);
	await assert.rejects(e.mutation("createProfile", { handle: "no spaces", name: "A" }, user("x")), /handle is 3-20/);
	await assert.rejects(e.mutation("createProfile", { handle: "okay", name: "A".repeat(51) }, user("x")), /at most 50/);
	await assert.rejects(e.mutation("createPost", { text: "hi" }, user("noprofile")), /Create your profile first/);
});

test("nobody can delete or change someone else's posts, comments or notifications", async () => {
	const e = await setup();
	const post = (await e.mutation("createPost", { text: "Asha's post" }, asha)) as string;
	await assert.rejects(e.mutation("deletePost", { id: post }, ravi), /only delete your own posts/);
	await assert.rejects(e.mutation("deletePost", { id: post }, nobody), /Sign in first/);
	const mine = (await e.mutation("addComment", { post, text: "Ravi's comment" }, ravi)) as string;
	const theirs = (await e.mutation("addComment", { post, text: "Asha replies", parent: mine }, asha)) as string;
	await assert.rejects(e.mutation("deleteComment", { id: theirs }, ravi), /only delete your own comments/);
	// The post's author may remove any comment on it, with its replies.
	await e.mutation("deleteComment", { id: mine }, asha);
	assert.equal(((await e.query("post", { id: post }, asha)) as { commentCount: number; comments: unknown[] }).commentCount, 0);
	// Ravi cannot mark Asha's notifications read.
	const [n] = (await e.query("notifications", {}, asha)) as { _id: string; read: boolean }[];
	await e.mutation("markRead", { id: n._id }, ravi);
	assert.equal(((await e.query("notifications", {}, asha)) as { read: boolean }[])[0].read, false);
	await e.mutation("markRead", {}, asha);
	assert.equal(await e.query("unreadCount", {}, asha), 0);
	await e.mutation("deletePost", { id: post }, asha);
	assert.equal(await e.query("post", { id: post }, asha), null);
});

test("follow, feed, like, save and notifications", async () => {
	const e = await setup();
	const ravisPost = (await e.mutation("createPost", { text: "hello @asha_k" }, ravi)) as string;
	assert.deepEqual(await e.query("feed", {}, asha), []); // not following yet
	await e.mutation("follow", { handle: "ravi" }, asha);
	await e.mutation("follow", { handle: "ravi" }, asha); // repeating is safe
	await assert.rejects(e.mutation("follow", { handle: "asha_k" }, asha), /yourself/);
	let feed = (await e.query("feed", {}, asha)) as Post[];
	assert.deepEqual(feed.map((p) => p.text), ["hello @asha_k"]);
	await e.mutation("like", { post: ravisPost }, asha);
	await e.mutation("like", { post: ravisPost }, asha);
	feed = (await e.query("feed", {}, asha)) as Post[];
	assert.deepEqual([feed[0].likeCount, feed[0].likedByMe], [1, true]);
	await e.mutation("unlike", { post: ravisPost }, asha);
	assert.equal(((await e.query("feed", {}, asha)) as Post[])[0].likeCount, 0);
	await e.mutation("save", { post: ravisPost, saved: true }, asha);
	assert.equal(((await e.query("savedPosts", {}, asha)) as Post[]).length, 1);
	const kinds = ((await e.query("notifications", {}, ravi)) as { kind: string }[]).map((n) => n.kind).sort();
	assert.deepEqual(kinds, ["follow", "like"]);
	assert.deepEqual(((await e.query("notifications", {}, asha)) as { kind: string }[]).map((n) => n.kind), ["mention"]);
	await e.mutation("unfollow", { handle: "ravi" }, asha);
	assert.equal(((await e.query("feed", {}, asha)) as Post[]).length, 0);
});

test("length limits and the posting rate limit", async () => {
	const e = await setup();
	await assert.rejects(e.mutation("createPost", { text: "   " }, asha), /can't be empty/);
	await assert.rejects(e.mutation("createPost", { text: "x".repeat(501) }, asha), /at most 500/);
	await assert.rejects(e.mutation("addComment", { post: (await e.mutation("createPost", { text: "p" }, ravi)) as string, text: "x".repeat(301) }, asha), /at most 300/);
	for (let i = 0; i < 4; i++) await e.mutation("createPost", { text: `post ${i}` }, asha); // 4 + 0 so far; the limit is 5 a minute
	await e.mutation("createPost", { text: "fifth" }, asha);
	await assert.rejects(e.mutation("createPost", { text: "sixth" }, asha), /too fast/);
	await e.mutation("createPost", { text: "ravi is not limited by asha" }, ravi);
});

test("photos: only images, and they are served from the post", async () => {
	const e = await setup();
	const upload = async (type: string, body = "x") => (await e.upload(new URL((await e.mutation("uploadUrl", {}, asha)) as string).searchParams.get("token"), new Blob([body]), type));
	await assert.rejects(e.mutation("createPost", { text: "hi", image: await upload("text/plain") }, asha), /not an image/);
	const image = await upload("image/png", "png-bytes");
	const id = (await e.mutation("createPost", { text: "", image }, asha)) as string;
	const [p] = (await e.query("userPosts", { handle: "asha_k" }, ravi)) as Post[];
	assert.match(p.imageUrl ?? "", /^https:\/\/p\.example\/api\/storage\//);
	await e.mutation("deletePost", { id }, asha);
	assert.equal(files.size, 1); // only the rejected text file is left behind; the image went with its post
});
