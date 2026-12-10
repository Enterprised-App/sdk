// HTTP routes: your own endpoints (webhooks, file downloads, anything that isn't a function call). Pass the router
// to createProject({ http }); routes are served from the project's own address.
//
//   const http = httpRouter();
//   http.route({ path: "/razorpay/webhook", method: "POST", handler: razorpayWebhook });   // an httpAction
//   http.route({ pathPrefix: "/files/", method: "GET", handler: download });
//
// /api/ and /admin are the project's own and can't be used.
import type { FunctionDef } from "./engine.ts";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export type HttpRoute = { path?: string; pathPrefix?: string; method: (typeof METHODS)[number]; handler: FunctionDef<"http"> };

export function httpRouter() {
	const routes: HttpRoute[] = [];
	return {
		routes,
		route(r: HttpRoute) {
			const p = r.path ?? r.pathPrefix;
			if (!p || (r.path && r.pathPrefix) || !p.startsWith("/")) throw new Error("A route needs either path or pathPrefix, starting with /");
			if (r.pathPrefix && !r.pathPrefix.endsWith("/")) throw new Error(`pathPrefix "${r.pathPrefix}" must end with /`);
			if (p === "/api" || p.startsWith("/api/") || p.startsWith("/admin")) throw new Error(`"${p}" is used by the project itself`);
			if (!METHODS.includes(r.method)) throw new Error(`Method must be one of ${METHODS.join(", ")}`);
			if (r.handler?.kind !== "http") throw new Error(`The handler for ${r.method} ${p} must be an httpAction`);
			if (routes.some((x) => x.method === r.method && x.path === r.path && x.pathPrefix === r.pathPrefix)) throw new Error(`${r.method} ${p} is routed twice`);
			routes.push(r);
		},
		/** The route for a request: an exact path first, then the longest matching prefix. */
		lookup(path: string, method: string): HttpRoute | undefined {
			const m = routes.filter((r) => r.method === method);
			return m.find((r) => r.path === path) ?? m.filter((r) => r.pathPrefix && path.startsWith(r.pathPrefix)).sort((a, b) => b.pathPrefix!.length - a.pathPrefix!.length)[0];
		},
	};
}
export type HttpRouter = ReturnType<typeof httpRouter>;
