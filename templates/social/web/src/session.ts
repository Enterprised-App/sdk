// The one place that knows how sign-in works. Everything else uses `db` and `useSession`.
//
// Sign-in is Enterprised's built-in email code: db.auth.requestCode(email), then db.auth.verifyCode(email, code). The client
// keeps the session token (below, in localStorage) and sends it with every call, so functions see ctx.auth.getUserIdentity().
// If your project signs in another way (Clerk, Auth0, Google...), change only this file: `db.setAuth(() => token)` is all
// the backend needs.
import { useSyncExternalStore } from "react";
import { EnterprisedClient } from "enterprised-sdk/client";
import type * as api from "../../enterprised/functions";

export const API = (import.meta.env.VITE_API as string | undefined) ?? "http://localhost:8787";

const KEY = "social-token";
let token: string | null = localStorage.getItem(KEY);
const listeners = new Set<() => void>();
const storage = {
	get: () => token,
	set: (t: string | null) => {
		token = t;
		if (t) localStorage.setItem(KEY, t); else localStorage.removeItem(KEY);
		listeners.forEach((l) => l());
	},
};
export const db = new EnterprisedClient<typeof api>(API, { storage });

export const sendCode = (email: string) => db.auth.requestCode(email);
export const verifyCode = async (email: string, code: string) => { await db.auth.verifyCode(email, code); };
export const signOut = () => db.auth.signOut();
export const useSignedIn = () => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => !!token);
