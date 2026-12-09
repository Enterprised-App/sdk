// Compile-time checks (run by `npm run typecheck`): the client knows every function's name, arguments and result.
import { EnterprisedClient } from "../src/client.ts";
import type * as api from "../example/functions.ts";

const db = new EnterprisedClient<typeof api>("http://localhost:8787");
export async function checks() {
	const tasks = await db.query("listTasks");
	tasks[0].text satisfies string;
	tasks[0]._id satisfies `tasks:${string}`;
	const id = await db.mutation("addTask", { text: "x" });
	await db.mutation("toggleTask", { id });
	// @ts-expect-error unknown function
	await db.query("nope");
	// @ts-expect-error a mutation is not a query
	await db.query("addTask", { text: "x" });
	// @ts-expect-error missing required argument
	await db.mutation("addTask", {});
	// @ts-expect-error wrong type
	await db.mutation("addTask", { text: 1 });
	// @ts-expect-error id from the wrong table
	await db.mutation("toggleTask", { id: "lists:1" });
	db.subscribe("openTasks", {}, (open) => open.map((t) => t.done satisfies boolean));
}
