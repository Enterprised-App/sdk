// The one place that knows how sign-in works. Everything else uses `db` and `useSession`.
//
// Sign-in is by email code: ask for a code, type it in, get a token. The two addresses below are Enterprised's built-in
// email sign-in; if your project signs in another way (Clerk, Auth0, Google...), change only this file: `db.setAuth(() => token)`
// is all the backend needs, and the functions only ever see ctx.auth.getUserIdentity().
import { useSyncExternalStore } from "react";
import { EnterprisedClient } from "enterprised-sdk/client";
import type * as api from "../../enterprised/functions";

export const API = (import.meta.env.VITE_API as string | undefined) ?? "http://localhost:8787";
export const db = new EnterprisedClient<typeof api>(API);

const KEY = "social-token";
let token: string | null = localStorage.getItem(KEY);
const listeners = new Set<() => void>();
db.setAuth(() => token);

function set(t: string | null) {
	token = t;
	if (t) localStorage.setItem(KEY, t); else localStorage.removeItem(KEY);
	db.setAuth(() => token);
	listeners.forEach((l) => l());
}

async function post(path: string, body: unknown) {
	const res = await fetch(`${API}/api/auth/email/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const out = (await res.json().catch(() => ({}))) as { error?: string; token?: string };
	if (!res.ok) throw new Error(out.error ?? "Sign-in failed. Try again");
	return out;
}
export const sendCode = (email: string) => post("start", { email });
export const verifyCode = async (email: string, code: string) => {
	const { token: t } = await post("verify", { email, code });
	if (!t) throw new Error("Sign-in failed. Try again");
	set(t);
};
export const signOut = () => set(null);
export const useSignedIn = () => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => !!token);
