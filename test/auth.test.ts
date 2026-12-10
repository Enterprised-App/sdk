import assert from "node:assert/strict";
import { test } from "node:test";
import { validProviders, verifyToken } from "../src/auth.ts";

const ISSUER = "https://auth.example.test";
const providers = [{ issuer: ISSUER, audience: "my-app" }];
const enc = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

async function keyPair(kid: string) {
	const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
	return { privateKey, jwk: { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid, alg: "RS256" } };
}
async function sign(privateKey: CryptoKey, claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }) {
	const body = `${enc(header)}.${enc(claims)}`;
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(body));
	return `${body}.${Buffer.from(sig).toString("base64url")}`;
}
/** A fake provider: serves its discovery document and whichever keys are current, and counts key fetches. */
function provider(keys: () => JsonWebKey[]) {
	const counter = { jwks: 0 };
	const get = (async (url: string) => {
		if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ jwks_uri: `${ISSUER}/jwks` });
		if (url === `${ISSUER}/jwks`) { counter.jwks++; return Response.json({ keys: keys() }); }
		return new Response("no", { status: 404 });
	}) as typeof fetch;
	return { get, counter };
}
const now = Math.floor(Date.now() / 1000);
const good = { iss: ISSUER, aud: "my-app", sub: "user_1", email: "a@b.in", exp: now + 600 };

test("a valid token gives the user's identity", async () => {
	const k = await keyPair("k1");
	const { get } = provider(() => [k.jwk]);
	const id = await verifyToken(await sign(k.privateKey, good), providers, get);
	assert.equal(id.subject, "user_1");
	assert.equal(id.tokenIdentifier, `${ISSUER}|user_1`);
	assert.equal(id.email, "a@b.in");
	assert.equal("exp" in id, false);
});

test("tokens for another app, expired, from another issuer, unsigned or tampered with are refused", async () => {
	const k = await keyPair("k1");
	const { get } = provider(() => [k.jwk]);
	const refused = (t: Promise<string> | string, msg: RegExp) => assert.rejects(async () => verifyToken(await t, providers, get), msg);
	await refused(sign(k.privateKey, { ...good, aud: "other-app" }), /different app/);
	await refused(sign(k.privateKey, { ...good, exp: now - 3600 }), /expired/);
	await refused(sign(k.privateKey, { ...good, iss: "https://evil.test" }), /doesn't trust/);
	await refused(`${enc({ alg: "none" })}.${enc(good)}.`, /not accepted/);
	const real = await sign(k.privateKey, good);
	const [h, , s] = real.split(".");
	await refused(`${h}.${enc({ ...good, sub: "admin" })}.${s}`, /signature/);
	const other = await keyPair("k1");
	await refused(sign(other.privateKey, good), /signature/);
});

test("a rotated key is fetched again once", async () => {
	const a = await keyPair("k1");
	const b = await keyPair("k2");
	let current = [a.jwk];
	const { get, counter } = provider(() => current);
	await verifyToken(await sign(a.privateKey, good), providers, get);
	current = [b.jwk];
	const id = await verifyToken(await sign(b.privateKey, good, { alg: "RS256", kid: "k2" }), providers, get);
	assert.equal(id.subject, "user_1");
	assert.ok(counter.jwks >= 2);
});

test("provider settings are checked before saving", () => {
	assert.deepEqual(validProviders([{ issuer: "https://x.clerk.accounts.dev/", audience: "convex" }]), [{ issuer: "https://x.clerk.accounts.dev", audience: "convex" }]);
	assert.throws(() => validProviders([{ issuer: "http://x.test", audience: "a" }]), /https/);
	assert.throws(() => validProviders([{ issuer: "https://x.test", audience: "" }]), /audience/);
	assert.throws(() => validProviders("nope"), /list/);
});
