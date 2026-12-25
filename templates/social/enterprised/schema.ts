import { defineSchema, defineTable, v } from "enterprised-sdk";

// `owner` is ctx.auth.getUserIdentity().tokenIdentifier: who signed in. Everything else points at a profile.
export default defineSchema({
	profiles: defineTable({ owner: v.string(), handle: v.string(), name: v.string(), bio: v.string(), avatar: v.optional(v.id("_storage")) })
		.index("by_owner", ["owner"])
		.index("by_handle", ["handle"])
		.searchIndex("search_name", { searchField: "name" }),
	posts: defineTable({ author: v.id("profiles"), text: v.string(), image: v.optional(v.id("_storage")), likeCount: v.number(), commentCount: v.number() })
		.index("by_author", ["author"]),
	follows: defineTable({ follower: v.id("profiles"), followee: v.id("profiles") })
		.index("by_follower", ["follower", "followee"])
		.index("by_followee", ["followee"]),
	likes: defineTable({ post: v.id("posts"), profile: v.id("profiles") })
		.index("by_post_profile", ["post", "profile"])
		.index("by_profile", ["profile"]),
	saves: defineTable({ post: v.id("posts"), profile: v.id("profiles") })
		.index("by_profile_post", ["profile", "post"]),
	// A reply to another comment sets `parent`; the front end nests them.
	comments: defineTable({ post: v.id("posts"), author: v.id("profiles"), text: v.string(), parent: v.optional(v.id("comments")) })
		.index("by_post", ["post"])
		.index("by_author", ["author"]),
	notifications: defineTable({
		to: v.id("profiles"), from: v.id("profiles"),
		kind: v.union(v.literal("follow"), v.literal("like"), v.literal("comment"), v.literal("mention")),
		post: v.optional(v.id("posts")), read: v.boolean(),
	}).index("by_to", ["to"]),
});
