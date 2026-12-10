import { defineFunctions, FunctionError, v } from "../src/index.ts";
import schema from "./schema.ts";

const { query, mutation, action, internalMutation, httpAction } = defineFunctions(schema);

export const listTasks = query({
	handler: (ctx) => ctx.db.query("tasks").order("desc").collect(),
});

export const openTasks = query({
	args: { list: v.optional(v.id("lists")) },
	handler: (ctx, { list }) => ctx.db.query("tasks").filter((t) => !t.done && (!list || t.list === list)).collect(),
});

export const addTask = mutation({
	args: { text: v.string(), list: v.optional(v.id("lists")) },
	handler: async (ctx, { text, list }) => {
		if (!text.trim()) throw new FunctionError("A task needs some text");
		if (list && !(await ctx.db.get(list))) throw new FunctionError("That list does not exist");
		return ctx.db.insert("tasks", { text: text.trim(), done: false, list });
	},
});

export const toggleTask = mutation({
	args: { id: v.id("tasks") },
	handler: async (ctx, { id }) => {
		const task = await ctx.db.get(id);
		if (!task) throw new FunctionError("No such task");
		await ctx.db.patch(id, { done: !task.done });
	},
});

/** Moves every open task into a new list, all or nothing. */
export const archiveOpen = mutation({
	args: { name: v.string() },
	handler: async (ctx, { name }) => {
		const list = await ctx.db.insert("lists", { name });
		for (const t of await ctx.db.query("tasks").filter((t) => !t.done).collect()) await ctx.db.patch(t._id, { list });
		return list;
	},
});

/** Full-text search over tasks: live, like any query. */
export const searchTasks = query({
	args: { q: v.string() },
	handler: (ctx, { q }) => ctx.db.query("tasks").withSearchIndex("search_text", (s) => s.search("text", q)).take(20),
});

/** Adds a task after a delay, through the scheduler. */
export const addLater = mutation({
	args: { text: v.string(), ms: v.number() },
	handler: (ctx, { text, ms }) => ctx.scheduler.runAfter(ms, "addTaskInternal", { text }),
});
export const addTaskInternal = internalMutation({
	args: { text: v.string() },
	handler: (ctx, { text }) => ctx.db.insert("tasks", { text, done: false }),
});
export const tick = internalMutation({ handler: (ctx) => ctx.db.insert("tasks", { text: "cron tick", done: true }) });

/** A toy embedding (letter counts), so the example needs no API key. A real app would call an embeddings API here. */
const embed = (text: string) => ["a", "e", "i", "o"].map((c) => [...text.toLowerCase()].filter((x) => x === c).length + 0.01);

export const addNote = action({
	args: { title: v.string(), body: v.optional(v.string()) },
	handler: async (ctx, { title, body }) => {
		const file = body ? await ctx.storage.store(new Blob([body], { type: "text/plain" })) : undefined;
		return ctx.runMutation("saveNote", { title, embedding: embed(title), file });
	},
});
export const saveNote = internalMutation({
	args: { title: v.string(), embedding: v.array(v.number()), file: v.optional(v.id("_storage")) },
	handler: (ctx, a) => ctx.db.insert("notes", a),
});
export const similarNotes = action({
	args: { text: v.string() },
	handler: async (ctx, { text }) => ctx.vectorSearch("notes", "by_embedding", { vector: embed(text), limit: 3 }),
});
export const noteFile = query({
	args: { id: v.id("notes") },
	handler: async (ctx, { id }) => {
		const note = await ctx.db.get(id);
		return note?.file ? ctx.storage.getUrl(note.file) : null;
	},
});
export const uploadUrl = mutation({ handler: (ctx) => ctx.storage.generateUploadUrl() });
export const greeting = query({ handler: (ctx) => ctx.env.GREETING ?? null });

/** An HTTP route handler (see worker.ts): a webhook that adds a task. */
export const webhook = httpAction(async (ctx, req) => {
	const { text } = (await req.json()) as { text: string };
	const id = await ctx.runMutation("addTaskInternal", { text });
	return Response.json({ id });
});
