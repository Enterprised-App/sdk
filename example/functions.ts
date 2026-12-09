import { defineFunctions, FunctionError, v } from "../src/index.ts";
import schema from "./schema.ts";

const { query, mutation } = defineFunctions(schema);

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
