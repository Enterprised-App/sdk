import { defineSchema, defineTable, v } from "../src/index.ts";

export default defineSchema({
	tasks: defineTable({ text: v.string(), done: v.boolean(), list: v.optional(v.id("lists")) }),
	lists: defineTable({ name: v.string() }),
});
