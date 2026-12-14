import { test } from "node:test";
import assert from "node:assert/strict";
import {
	accessConfig,
	authorizationUrl,
	base64url,
	emailAllowed,
	exchangeCode,
	parseEmails,
	pkceChallenge,
	verifyIdToken,
	type AccessConfig,
} from "../src/access.ts";

const ISSUER = "https://myteam.cloudflareaccess.com/cdn-cgi/access/sso/oidc/abc123client";
const ENV = {
	ACCESS_ISSUER: ISSUER,
	ACCESS_CLIENT_ID: "abc123client",
	ACCESS_CLIENT_SECRET: "s".repeat(40),
	ALLOWED_EMAILS: "Owner@Example.edu, second@example.com",
};
const config = accessConfig(ENV).config as AccessConfig;

const keys = await crypto.subtle.generateKey(
	{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
	true,
	["sign", "verify"],
);
const other = await crypto.subtle.generateKey(
	{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
	true,
	["sign", "verify"],
);
const publicJwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", use: "sig" };
const now = Math.floor(Date.now() / 1000);
const enc = (o: unknown) => base64url(new TextEncoder().encode(JSON.stringify(o)));

async function sign(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }, key = keys.privateKey) {
	const data = `${enc(header)}.${enc(claims)}`;
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(data));
	return `${data}.${base64url(sig)}`;
}

const good = { iss: ISSUER, aud: "abc123client", sub: "u1", email: "owner@example.edu", exp: now + 300, iat: now, nonce: "n1" };
const jwksFetch = async (url: string) => {
	assert.equal(url, `${ISSUER}/jwks`);
	return new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { "Content-Type": "application/json" } });
};

test("Access settings: all four are needed, and a bad issuer is refused", () => {
	assert.ok(config);
	assert.equal(config.tokenUrl, `${ISSUER}/token`);
	assert.deepEqual(config.allowedEmails, ["owner@example.edu", "second@example.com"]);
	assert.ok(accessConfig({}).problems.length >= 4);
	assert.equal(accessConfig({ ...ENV, ALLOWED_EMAILS: " , not-an-email" }).config, undefined);
	assert.equal(accessConfig({ ...ENV, ACCESS_CLIENT_SECRET: "" }).config, undefined);
	for (const issuer of [
		"http://myteam.cloudflareaccess.com/cdn-cgi/access/sso/oidc/x",
		"https://evil.example/cdn-cgi/access/sso/oidc/x",
		"https://myteam.cloudflareaccess.com.evil.example/cdn-cgi/access/sso/oidc/x",
		"http://127.0.0.1:9922/oidc",
	]) {
		assert.equal(accessConfig({ ...ENV, ACCESS_ISSUER: issuer }).config, undefined, issuer);
	}
	assert.ok(accessConfig({ ...ENV, ACCESS_ISSUER: "http://127.0.0.1:9922/oidc", ALLOW_LOOPBACK_ACCESS: "true" }).config);
});

test("email allow-list ignores case and spaces, nothing else", () => {
	assert.equal(emailAllowed(" OWNER@example.edu ", config.allowedEmails), true);
	assert.equal(emailAllowed("owner@example.edu.evil", config.allowedEmails), false);
	assert.equal(emailAllowed(undefined, config.allowedEmails), false);
	assert.deepEqual(parseEmails("a@b.co,,bad, c@d.org"), ["a@b.co", "c@d.org"]);
});

test("the Access sign-in link carries PKCE, state and nonce", async () => {
	const challenge = await pkceChallenge("verifier");
	const url = new URL(authorizationUrl(config, "https://w.example/callback", "st", challenge, "n1"));
	assert.equal(url.origin + url.pathname, `${ISSUER}/authorization`);
	assert.equal(url.searchParams.get("client_id"), "abc123client");
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.equal(url.searchParams.get("scope"), "openid email");
	assert.equal(url.searchParams.get("nonce"), "n1");
	assert.equal(url.searchParams.get("state"), "st");
	assert.equal(url.searchParams.get("client_secret"), null);
});

test("the code exchange posts to Access's token endpoint only", async () => {
	let seen: { url: string; body: URLSearchParams } | undefined;
	const idToken = await exchangeCode(config, "code1", "https://w.example/callback", "ver", async (url, init) => {
		seen = { url, body: new URLSearchParams(String(init?.body)) };
		return new Response(JSON.stringify({ id_token: "x.y.z" }), { headers: { "Content-Type": "application/json" } });
	});
	assert.equal(idToken, "x.y.z");
	assert.equal(seen?.url, `${ISSUER}/token`);
	assert.equal(seen?.body.get("code_verifier"), "ver");
	assert.equal(seen?.body.get("client_secret"), ENV.ACCESS_CLIENT_SECRET);
	await assert.rejects(exchangeCode(config, "c", "r", "v", async () => new Response("no", { status: 400 })), /refused/);
	await assert.rejects(exchangeCode(config, "c", "r", "v", async () => new Response("{}")), /no ID token/);
});

test("a correctly signed Access ID token is accepted", async () => {
	const claims = await verifyIdToken(await sign(good), config, "n1", jwksFetch, now);
	assert.equal(claims.email, "owner@example.edu");
});

test("ID tokens with a bad signature, issuer, audience, time, nonce or algorithm are refused", async () => {
	const cases: Array<[string, Promise<string>]> = [
		["signed by another key", sign(good, undefined, other.privateKey)],
		["another issuer", sign({ ...good, iss: "https://evil.cloudflareaccess.com/cdn-cgi/access/sso/oidc/abc123client" })],
		["another audience", sign({ ...good, aud: "someone-else" })],
		["several audiences, no azp", sign({ ...good, aud: ["abc123client", "x"] })],
		["expired", sign({ ...good, exp: now - 3600 })],
		["not yet valid", sign({ ...good, nbf: now + 3600 })],
		["wrong nonce", sign({ ...good, nonce: "n2" })],
		["no email", sign({ ...good, email: undefined })],
		["unknown key id", sign(good, { alg: "RS256", kid: "other" })],
		["alg none", Promise.resolve(`${enc({ alg: "none" })}.${enc(good)}.`)],
		["alg HS256", sign(good, { alg: "HS256", kid: "k1" })],
		["garbage", Promise.resolve("not-a-jwt")],
	];
	for (const [name, token] of cases) {
		await assert.rejects(verifyIdToken(await token, config, "n1", jwksFetch, now), Error, name);
	}
	// A tampered payload with the original signature fails too.
	const [h, , s] = (await sign(good)).split(".");
	await assert.rejects(verifyIdToken(`${h}.${enc({ ...good, email: "attacker@example.com" })}.${s}`, config, "n1", jwksFetch, now), /signature/);
	// An empty expected nonce never matches.
	await assert.rejects(verifyIdToken(await sign({ ...good, nonce: "" }), config, "", jwksFetch, now), /does not match/);
	// The keys must load.
	await assert.rejects(verifyIdToken(await sign(good), config, "n1", async () => new Response("x", { status: 500 }), now), /signing keys/);
});
