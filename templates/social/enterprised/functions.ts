import { defineFunctions, FunctionError, v, type Doc, type Id, type MutationCtx, type QueryCtx } from "enterprised-sdk";
import schema from "./schema";

const { query, mutation } = defineFunctions(schema);
type Q = QueryCtx<typeof schema>;
type M = MutationCtx<typeof schema>;

// Abuse limits. Change them here, in one place.
export const LIMITS = { handle: [3, 20], name: 50, bio: 160, post: 500, comment: 300, image: 5_000_000, postsPerMinute: 5, commentsPerMinute: 10 } as const;
const HANDLE = /^[a-z0-9_]+$/;

// ---- who is calling ----

/** The caller's profile, or null when signed out or not yet set up. */
async function currentProfile(ctx: Q): Promise<Doc<typeof schema, "profiles"> | null> {
	const who = await ctx.auth.getUserIdentity();
	if (!who) return null;
	return ctx.db.query("profiles").withIndex("by_owner", (q) => q.eq("owner", who.tokenIdentifier)).first();
}
/** Every function that changes something starts here: the profile always comes from the sign-in, never from an argument. */
async function requireMe(ctx: Q) {
	if (!(await ctx.auth.getUserIdentity())) throw new FunctionError("Sign in first");
	const me = await currentProfile(ctx);
	if (!me) throw new FunctionError("Create your profile first");
	return me;
}

// ---- small helpers ----

const clean = (s: string, max: number, what: string, min = 1) => {
	const t = s.trim();
	if (t.length < min) throw new FunctionError(`${what} can't be empty`);
	if (t.length > max) throw new FunctionError(`${what} can be at most ${max} characters`);
	return t;
};

/** At most `max` new rows by this author in the last minute. */
async function rateLimit(ctx: Q, table: "posts" | "comments", author: Id<"profiles">, max: number) {
	const recent = await ctx.db.query(table).withIndex("by_author", (q) => q.eq("author", author)).order("desc").take(max);
	if (recent.length >= max && Date.now() - recent[max - 1]._creationTime < 60_000) throw new FunctionError("You're posting too fast. Try again in a minute");
}

/** Only real images up to 5 MB. (Storage can't say who uploaded a file, so this checks the file, not the uploader.) */
async function checkImage(ctx: Q, id: Id<"_storage"> | undefined) {
	if (!id) return;
	const meta = await ctx.storage.getMetadata(id);
	if (!meta || !meta.contentType?.startsWith("image/")) throw new FunctionError("That file is not an image");
	if (meta.size > LIMITS.image) throw new FunctionError("Images can be at most 5 MB");
}

async function notify(ctx: M, to: Id<"profiles">, from: Id<"profiles">, kind: Doc<typeof schema, "notifications">["kind"], post?: Id<"posts">) {
	if (to !== from) await ctx.db.insert("notifications", { to, from, kind, post, read: false });
}

/** Notifies each @handle in the text (at most 5, once each). */
async function notifyMentions(ctx: M, text: string, from: Id<"profiles">, post: Id<"posts">, skip: Id<"profiles">[]) {
	const handles = [...new Set([...text.toLowerCase().matchAll(/@([a-z0-9_]{3,20})/g)].map((m) => m[1]))].slice(0, 5);
	for (const h of handles) {
		const p = await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", h)).first();
		if (p && !skip.includes(p._id)) await notify(ctx, p._id, from, "mention", post);
	}
}

const card = async (ctx: Q, p: Doc<typeof schema, "profiles">) => ({
	_id: p._id, handle: p.handle, name: p.name, bio: p.bio, avatarUrl: p.avatar ? await ctx.storage.getUrl(p.avatar) : null,
});

/** A post as the screen shows it: with its author, picture address, and whether the viewer liked or saved it. */
async function present(ctx: Q, post: Doc<typeof schema, "posts">, me: Doc<typeof schema, "profiles"> | null) {
	const author = await ctx.db.get(post.author);
	return {
		_id: post._id, _creationTime: post._creationTime, text: post.text, likeCount: post.likeCount, commentCount: post.commentCount,
		imageUrl: post.image ? await ctx.storage.getUrl(post.image) : null,
		author: author ? await card(ctx, author) : null,
		likedByMe: !!me && !!(await ctx.db.query("likes").withIndex("by_post_profile", (q) => q.eq("post", post._id).eq("profile", me._id)).first()),
		savedByMe: !!me && !!(await ctx.db.query("saves").withIndex("by_profile_post", (q) => q.eq("profile", me._id).eq("post", post._id)).first()),
	};
}
const pageSize = (n?: number) => Math.max(1, Math.min(n ?? 20, 100));

// ---- profiles ----

export const me = query({ handler: async (ctx) => { const p = await currentProfile(ctx); return p ? card(ctx, p) : null; } });

export const createProfile = mutation({
	args: { handle: v.string(), name: v.string(), bio: v.optional(v.string()) },
	handler: async (ctx, a) => {
		const who = await ctx.auth.getUserIdentity();
		if (!who) throw new FunctionError("Sign in first");
		if (await currentProfile(ctx)) throw new FunctionError("You already have a profile");
		const handle = a.handle.trim().toLowerCase();
		const [min, max] = LIMITS.handle;
		if (handle.length < min || handle.length > max || !HANDLE.test(handle)) throw new FunctionError(`A handle is ${min}-${max} letters, numbers or underscores`);
		if (await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", handle)).first()) throw new FunctionError("That handle is taken");
		return ctx.db.insert("profiles", { owner: who.tokenIdentifier, handle, name: clean(a.name, LIMITS.name, "Your name"), bio: clean(a.bio ?? "", LIMITS.bio, "Your bio", 0) });
	},
});

export const updateProfile = mutation({
	args: { name: v.optional(v.string()), bio: v.optional(v.string()), avatar: v.optional(v.id("_storage")) },
	handler: async (ctx, a) => {
		const me = await requireMe(ctx);
		await checkImage(ctx, a.avatar);
		await ctx.db.patch(me._id, {
			...(a.name !== undefined && { name: clean(a.name, LIMITS.name, "Your name") }),
			...(a.bio !== undefined && { bio: clean(a.bio, LIMITS.bio, "Your bio", 0) }),
			...(a.avatar !== undefined && { avatar: a.avatar }),
		});
		if (a.avatar && me.avatar && me.avatar !== a.avatar) await ctx.storage.delete(me.avatar);
	},
});

export const profile = query({
	args: { handle: v.string() },
	handler: async (ctx, { handle }) => {
		const p = await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", handle.toLowerCase())).first();
		if (!p) return null;
		const me = await currentProfile(ctx);
		// ponytail: counts read every row; keep counters on the profile if someone has thousands of followers
		const [followers, following, posts] = await Promise.all([
			ctx.db.query("follows").withIndex("by_followee", (q) => q.eq("followee", p._id)).collect(),
			ctx.db.query("follows").withIndex("by_follower", (q) => q.eq("follower", p._id)).collect(),
			ctx.db.query("posts").withIndex("by_author", (q) => q.eq("author", p._id)).collect(),
		]);
		return { ...(await card(ctx, p)), followers: followers.length, following: following.length, posts: posts.length, isMe: me?._id === p._id, isFollowing: !!me && followers.some((f) => f.follower === me._id) };
	},
});

export const searchProfiles = query({
	args: { q: v.string() },
	handler: async (ctx, { q }) => {
		if (!q.trim()) return [];
		const found = await ctx.db.query("profiles").withSearchIndex("search_name", (s) => s.search("name", q)).take(10);
		return Promise.all(found.map((p) => card(ctx, p)));
	},
});

// ---- posts ----

export const uploadUrl = mutation({ handler: async (ctx) => { await requireMe(ctx); return ctx.storage.generateUploadUrl(); } });

export const createPost = mutation({
	args: { text: v.string(), image: v.optional(v.id("_storage")) },
	handler: async (ctx, a) => {
		const me = await requireMe(ctx);
		const text = clean(a.text, LIMITS.post, "Your post", a.image ? 0 : 1);
		await rateLimit(ctx, "posts", me._id, LIMITS.postsPerMinute);
		await checkImage(ctx, a.image);
		const id = await ctx.db.insert("posts", { author: me._id, text, image: a.image, likeCount: 0, commentCount: 0 });
		await notifyMentions(ctx, text, me._id, id, []);
		return id;
	},
});

/** Only the author can delete a post. Its comments, likes, saves and picture go with it. */
export const deletePost = mutation({
	args: { id: v.id("posts") },
	handler: async (ctx, { id }) => {
		const me = await requireMe(ctx);
		const post = await ctx.db.get(id);
		if (!post) return;
		if (post.author !== me._id) throw new FunctionError("You can only delete your own posts");
		for (const c of await ctx.db.query("comments").withIndex("by_post", (q) => q.eq("post", id)).collect()) await ctx.db.delete(c._id);
		for (const l of await ctx.db.query("likes").withIndex("by_post_profile", (q) => q.eq("post", id)).collect()) await ctx.db.delete(l._id);
		for (const s of (await ctx.db.query("saves").collect()).filter((s) => s.post === id)) await ctx.db.delete(s._id); // ponytail: scans saves; add a by_post index if saves get big
		if (post.image) await ctx.storage.delete(post.image);
		await ctx.db.delete(id);
	},
});

/** Posts from the people you follow and your own, newest first. Live: it updates as they post. Ask for a bigger `limit` as the reader scrolls. */
export const feed = query({
	args: { limit: v.optional(v.number()) },
	handler: async (ctx, { limit }) => {
		const me = await currentProfile(ctx);
		if (!me) return [];
		const n = pageSize(limit);
		const following = await ctx.db.query("follows").withIndex("by_follower", (q) => q.eq("follower", me._id)).take(500);
		// ponytail: reads the latest n posts of each person you follow, then merges. Fine for hundreds of follows; fan out on write beyond that.
		const lists = await Promise.all([me._id, ...following.map((f) => f.followee)].map((a) => ctx.db.query("posts").withIndex("by_author", (q) => q.eq("author", a)).order("desc").take(n)));
		const top = lists.flat().sort((a, b) => b._creationTime - a._creationTime).slice(0, n);
		return Promise.all(top.map((p) => present(ctx, p, me)));
	},
});

export const userPosts = query({
	args: { handle: v.string(), limit: v.optional(v.number()) },
	handler: async (ctx, { handle, limit }) => {
		const p = await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", handle.toLowerCase())).first();
		if (!p) return [];
		const me = await currentProfile(ctx);
		const posts = await ctx.db.query("posts").withIndex("by_author", (q) => q.eq("author", p._id)).order("desc").take(pageSize(limit));
		return Promise.all(posts.map((x) => present(ctx, x, me)));
	},
});

/** One post with all its comments (a flat list: each has `parent`, so the screen can nest replies). */
export const post = query({
	args: { id: v.id("posts") },
	handler: async (ctx, { id }) => {
		const p = await ctx.db.get(id);
		if (!p) return null;
		const me = await currentProfile(ctx);
		const comments = await ctx.db.query("comments").withIndex("by_post", (q) => q.eq("post", id)).take(500);
		return {
			...(await present(ctx, p, me)),
			comments: await Promise.all(comments.map(async (c) => {
				const a = await ctx.db.get(c.author);
				return { _id: c._id, _creationTime: c._creationTime, text: c.text, parent: c.parent ?? null, author: a ? await card(ctx, a) : null, mine: c.author === me?._id };
			})),
		};
	},
});

// ---- follows, likes, saves (all safe to repeat) ----

export const follow = mutation({
	args: { handle: v.string() },
	handler: async (ctx, { handle }) => {
		const me = await requireMe(ctx);
		const target = await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", handle.toLowerCase())).first();
		if (!target) throw new FunctionError("No such person");
		if (target._id === me._id) throw new FunctionError("You can't follow yourself");
		if (await ctx.db.query("follows").withIndex("by_follower", (q) => q.eq("follower", me._id).eq("followee", target._id)).first()) return;
		await ctx.db.insert("follows", { follower: me._id, followee: target._id });
		await notify(ctx, target._id, me._id, "follow");
	},
});

export const unfollow = mutation({
	args: { handle: v.string() },
	handler: async (ctx, { handle }) => {
		const me = await requireMe(ctx);
		const target = await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", handle.toLowerCase())).first();
		const row = target && await ctx.db.query("follows").withIndex("by_follower", (q) => q.eq("follower", me._id).eq("followee", target._id)).first();
		if (row) await ctx.db.delete(row._id);
	},
});

export const like = mutation({
	args: { post: v.id("posts") },
	handler: async (ctx, { post }) => {
		const me = await requireMe(ctx);
		const p = await ctx.db.get(post);
		if (!p) throw new FunctionError("No such post");
		if (await ctx.db.query("likes").withIndex("by_post_profile", (q) => q.eq("post", post).eq("profile", me._id)).first()) return;
		await ctx.db.insert("likes", { post, profile: me._id });
		await ctx.db.patch(post, { likeCount: p.likeCount + 1 });
		await notify(ctx, p.author, me._id, "like", post);
	},
});

export const unlike = mutation({
	args: { post: v.id("posts") },
	handler: async (ctx, { post }) => {
		const me = await requireMe(ctx);
		const p = await ctx.db.get(post);
		const row = await ctx.db.query("likes").withIndex("by_post_profile", (q) => q.eq("post", post).eq("profile", me._id)).first();
		if (p && row) { await ctx.db.delete(row._id); await ctx.db.patch(post, { likeCount: Math.max(0, p.likeCount - 1) }); }
	},
});

export const save = mutation({
	args: { post: v.id("posts"), saved: v.boolean() },
	handler: async (ctx, { post, saved }) => {
		const me = await requireMe(ctx);
		const row = await ctx.db.query("saves").withIndex("by_profile_post", (q) => q.eq("profile", me._id).eq("post", post)).first();
		if (saved && !row && (await ctx.db.get(post))) await ctx.db.insert("saves", { post, profile: me._id });
		if (!saved && row) await ctx.db.delete(row._id);
	},
});

export const savedPosts = query({
	handler: async (ctx) => {
		const me = await currentProfile(ctx);
		if (!me) return [];
		const rows = await ctx.db.query("saves").withIndex("by_profile_post", (q) => q.eq("profile", me._id)).order("desc").take(50);
		const posts = await Promise.all(rows.map((r) => ctx.db.get(r.post)));
		return Promise.all(posts.filter((p) => p !== null).map((p) => present(ctx, p, me)));
	},
});

// ---- comments ----

export const addComment = mutation({
	args: { post: v.id("posts"), text: v.string(), parent: v.optional(v.id("comments")) },
	handler: async (ctx, a) => {
		const me = await requireMe(ctx);
		const text = clean(a.text, LIMITS.comment, "Your comment");
		const p = await ctx.db.get(a.post);
		if (!p) throw new FunctionError("No such post");
		const parent = a.parent ? await ctx.db.get(a.parent) : null;
		if (a.parent && (!parent || parent.post !== a.post)) throw new FunctionError("That comment is not on this post");
		await rateLimit(ctx, "comments", me._id, LIMITS.commentsPerMinute);
		const id = await ctx.db.insert("comments", { post: a.post, author: me._id, text, parent: a.parent });
		await ctx.db.patch(a.post, { commentCount: p.commentCount + 1 });
		await notify(ctx, p.author, me._id, "comment", a.post);
		if (parent) await notify(ctx, parent.author, me._id, "comment", a.post);
		await notifyMentions(ctx, text, me._id, a.post, [p.author, ...(parent ? [parent.author] : [])]);
		return id;
	},
});

/** The comment's author or the post's author can delete it, with its replies. Nobody else. */
export const deleteComment = mutation({
	args: { id: v.id("comments") },
	handler: async (ctx, { id }) => {
		const me = await requireMe(ctx);
		const c = await ctx.db.get(id);
		if (!c) return;
		const p = await ctx.db.get(c.post);
		if (c.author !== me._id && p?.author !== me._id) throw new FunctionError("You can only delete your own comments");
		const all = await ctx.db.query("comments").withIndex("by_post", (q) => q.eq("post", c.post)).collect();
		const gone = new Set<string>([id]);
		for (let grew = true; grew;) { grew = false; for (const x of all) if (x.parent && gone.has(x.parent) && !gone.has(x._id)) { gone.add(x._id); grew = true; } }
		for (const gid of gone) await ctx.db.delete(gid as Id<"comments">);
		if (p) await ctx.db.patch(p._id, { commentCount: Math.max(0, p.commentCount - gone.size) });
	},
});

// ---- notifications ----

export const notifications = query({
	handler: async (ctx) => {
		const me = await currentProfile(ctx);
		if (!me) return [];
		const rows = await ctx.db.query("notifications").withIndex("by_to", (q) => q.eq("to", me._id)).order("desc").take(50);
		return Promise.all(rows.map(async (n) => {
			const from = await ctx.db.get(n.from);
			const post = n.post ? await ctx.db.get(n.post) : null;
			return { _id: n._id, _creationTime: n._creationTime, kind: n.kind, read: n.read, from: from ? await card(ctx, from) : null, post: post ? { _id: post._id, text: post.text.slice(0, 80) } : null };
		}));
	},
});

export const unreadCount = query({
	handler: async (ctx) => {
		const me = await currentProfile(ctx);
		if (!me) return 0;
		return (await ctx.db.query("notifications").withIndex("by_to", (q) => q.eq("to", me._id)).collect()).filter((n) => !n.read).length;
	},
});

/** Marks one notification (or all, with no id) as read. Only your own. */
export const markRead = mutation({
	args: { id: v.optional(v.id("notifications")) },
	handler: async (ctx, { id }) => {
		const me = await requireMe(ctx);
		const mine = (await ctx.db.query("notifications").withIndex("by_to", (q) => q.eq("to", me._id)).collect()).filter((n) => !n.read && (!id || n._id === id));
		for (const n of mine) await ctx.db.patch(n._id, { read: true });
	},
});
