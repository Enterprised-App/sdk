import { defineSchema, defineTable, v } from "../src/index.ts";

export default defineSchema({
	tasks: defineTable({ text: v.string(), done: v.boolean(), list: v.optional(v.id("lists")) })
		.searchIndex("search_text", { searchField: "text", filterFields: ["done"] }),
	notes: defineTable({ title: v.string(), embedding: v.array(v.number()), file: v.optional(v.id("_storage")) })
		.vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 4 }),
	lists: defineTable({ name: v.string() }),
});
