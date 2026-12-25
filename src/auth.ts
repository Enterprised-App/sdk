// Sign-in for a project's users: the app signs people in with any OpenID Connect provider (Clerk, Auth0, Google,
// Firebase, Supabase, Better Auth's JWT plugin...) and sends the ID token it gets. We check the token's signature
// against the provider's published keys, its issuer, audience and expiry, and hand functions the identity.
import { type Caller, type Engine, FunctionError, type UserIdentity } from "./engine.ts";

/** One provider the project trusts. audience is the app's client ID at that provider ("applicationID" in Convex). */
export type AuthProvider = { issuer: string; audience: string };

type Jwk = JsonWebKey & { kid?: string; alg?: string };
type Claims = { iss?: string; sub?: string; aud?: string | string[]; exp?: number; nbf?: number; [k: string]: unknown };

const SKEW = 60; // seconds of clock difference tolerated
const KEY_CACHE_MS = 10 * 60_000;
const keyCache = new Map<string, { at: number; keys: Jwk[] }>();

const trimSlash = (s: string) => s.replace(/\/+$/, "");

/** Checks a provider list before saving it. Issuers must be https, because their keys are fetched from there. */
export function validProviders(input: unknown): AuthProvider[] {
	if (!Array.isArray(input)) throw new FunctionError("providers must be a list of { issuer, audience }");
	return input.map((p, i) => {
		const issuer = typeof p?.issuer === "string" ? trimSlash(p.issuer.trim()) : "";
		const audience = typeof p?.audience === "string" ? p.audience.trim() : "";
		let url: URL | null = null;
		try { url = new URL(issuer); } catch { /* checked below */ }
		if (!url || url.protocol !== "https:") throw new FunctionError(`Provider ${i + 1}: issuer must be an https URL, like https://your-app.clerk.accounts.dev`);
		if (!audience) throw new FunctionError(`Provider ${i + 1}: audience is the app's client ID at the provider; tokens made for other apps are refused without it`);
		return { issuer, audience };
	});
}

function b64url(part: string): Uint8Array<ArrayBuffer> {
	const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}
const decodeJson = (part: string) => JSON.parse(new TextDecoder().decode(b64url(part)));

const ALGS: Record<string, { import: RsaHashedImportParams | EcKeyImportParams; verify: AlgorithmIdentifier | EcdsaParams }> = {
	RS256: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
	ES256: { import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
};

async function providerKeys(issuer: string, get: typeof fetch, fresh = false): Promise<Jwk[]> {
	const cached = keyCache.get(issuer);
	if (cached && !fresh && Date.now() - cached.at < KEY_CACHE_MS) return cached.keys;
	const config = await get(`${issuer}/.well-known/openid-configuration`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { jwks_uri?: string } | null;
	const jwksUri = config?.jwks_uri;
	if (!jwksUri || !jwksUri.startsWith("https://")) throw new FunctionError("The sign-in provider's keys could not be loaded");
	const jwks = await get(jwksUri).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { keys?: Jwk[] } | null;
	if (!Array.isArray(jwks?.keys)) throw new FunctionError("The sign-in provider's keys could not be loaded");
	keyCache.set(issuer, { at: Date.now(), keys: jwks.keys });
	return jwks.keys;
}

/** Verifies a token from one of `providers` and returns who it belongs to. Throws FunctionError when it isn't valid. */
export async function verifyToken(token: string, providers: AuthProvider[], get: typeof fetch = fetch, now = Date.now() / 1000): Promise<UserIdentity> {
	const parts = token.split(".");
	if (parts.length !== 3) throw new FunctionError("The sign-in token is not a JWT");
	let header: { alg?: string; kid?: string }, claims: Claims;
	try { header = decodeJson(parts[0]); claims = decodeJson(parts[1]); } catch { throw new FunctionError("The sign-in token is not a JWT"); }
	const alg = ALGS[header.alg ?? ""];
	if (!alg) throw new FunctionError(`Sign-in tokens signed with ${header.alg ?? "no algorithm"} are not accepted (RS256 or ES256)`);
	const provider = providers.find((p) => p.issuer === trimSlash(String(claims.iss ?? "")));
	if (!provider) throw new FunctionError("The sign-in token is from a provider this project doesn't trust");

	const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
	const signature = b64url(parts[2]);
	const check = async (keys: Jwk[]) => {
		for (const jwk of keys.filter((k) => (!header.kid || k.kid === header.kid) && (!k.alg || k.alg === header.alg))) {
			try {
				const key = await crypto.subtle.importKey("jwk", jwk, alg.import, false, ["verify"]);
				if (await crypto.subtle.verify(alg.verify, key, signature, signed)) return true;
			} catch { /* a key of another type */ }
		}
		return false;
	};
	// A key we haven't seen (the provider rotated) gets one fresh fetch.
	if (!(await check(await providerKeys(provider.issuer, get))) && !(await check(await providerKeys(provider.issuer, get, true)))) {
		throw new FunctionError("The sign-in token's signature is not valid");
	}

	const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (!audiences.includes(provider.audience)) throw new FunctionError("The sign-in token was made for a different app");
	if (typeof claims.exp !== "number" || claims.exp + SKEW < now) throw new FunctionError("The sign-in token has expired");
	if (typeof claims.nbf === "number" && claims.nbf - SKEW > now) throw new FunctionError("The sign-in token is not valid yet");
	if (typeof claims.sub !== "string" || !claims.sub) throw new FunctionError("The sign-in token names no user");

	const { iss: _i, aud: _a, exp: _e, nbf: _n, iat: _t, sub, ...rest } = claims;
	return { ...rest, subject: sub, issuer: provider.issuer, tokenIdentifier: `${provider.issuer}|${sub}` };
}

/** Built-in sign-in (the platform's AUTH binding): who a ps_ session token belongs to, for this project only. */
export type SessionAuth = { identify(token: string): Promise<UserIdentity | null> };
const SESSION = /^ps_[a-f0-9]{64}$/;

/** Providers from code (createProject's auth option) plus those the owner added in the dashboard or over MCP. */
const providersOf = (engine: Engine, fromCode: AuthProvider[]) => [...fromCode, ...engine.setting<AuthProvider[]>("authProviders", [])];

/** The public caller for a token: anonymous without one, refused (FunctionError) if it doesn't check out. */
export async function callerFor(token: string | null | undefined, engine: Engine, fromCode: AuthProvider[], session?: SessionAuth): Promise<Caller> {
	if (!token) return { identity: null };
	if (session && SESSION.test(token)) {
		const identity = await session.identify(token);
		if (!identity) throw new FunctionError("Your sign-in has ended. Please sign in again.");
		return { identity };
	}
	const providers = providersOf(engine, fromCode);
	if (!providers.length) throw new FunctionError("This project has no sign-in provider set up, so it can't accept sign-in tokens");
	return { identity: await verifyToken(token, providers) };
}
