/**
 * Cloudflare Access as the only way to sign in.
 *
 * The Worker is an OAuth server for Claude (workers-oauth-provider). Its
 * /authorize page hands the browser to a Cloudflare Access for SaaS (OIDC)
 * app, and /callback swaps Access's code for an ID token. The ID token is
 * checked here before anything is granted: RS256 signature against Access's
 * published keys, issuer, audience, expiry, nonce, and that the email is on
 * ALLOWED_EMAILS. Missing or bad settings stop sign-in (fail closed).
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AccessConfig {
	issuer: string;
	clientId: string;
	clientSecret: string;
	allowedEmails: string[];
	authorizationUrl: string;
	tokenUrl: string;
	jwksUrl: string;
}

export class AccessError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AccessError";
	}
}

const ISSUER_PATTERN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\/cdn-cgi\/access\/sso\/oidc\/[A-Za-z0-9_-]+$/;
const LOOPBACK_ISSUER = /^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]{1,5})?\/[A-Za-z0-9_\/-]+$/;
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

export function parseEmails(raw: string | undefined): string[] {
	return String(raw ?? "")
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter((e) => EMAIL.test(e));
}

export interface AccessEnv {
	ACCESS_ISSUER?: string;
	ACCESS_CLIENT_ID?: string;
	ACCESS_CLIENT_SECRET?: string;
	ALLOWED_EMAILS?: string;
	/** Local tests only: lets the issuer be a fake provider on this machine. */
	ALLOW_LOOPBACK_ACCESS?: string;
}

/** Reads the Access settings, or returns a plain list of what is missing or wrong. */
export function accessConfig(env: AccessEnv): { config?: AccessConfig; problems: string[] } {
	const problems: string[] = [];
	const issuer = String(env.ACCESS_ISSUER ?? "").trim().replace(/\/+$/, "");
	const clientId = String(env.ACCESS_CLIENT_ID ?? "").trim();
	const clientSecret = String(env.ACCESS_CLIENT_SECRET ?? "").trim();
	const allowedEmails = parseEmails(env.ALLOWED_EMAILS);
	const loopbackOk = env.ALLOW_LOOPBACK_ACCESS === "true" && LOOPBACK_ISSUER.test(issuer);
	if (!issuer) problems.push("ACCESS_ISSUER is not set");
	else if (!ISSUER_PATTERN.test(issuer) && !loopbackOk) {
		problems.push("ACCESS_ISSUER must look like https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<client id>");
	}
	if (!/^[A-Za-z0-9_-]{8,}$/.test(clientId)) problems.push("ACCESS_CLIENT_ID is not set");
	if (clientSecret.length < 16) problems.push("ACCESS_CLIENT_SECRET is not set");
	if (allowedEmails.length === 0) problems.push("ALLOWED_EMAILS has no email addresses");
	if (problems.length) return { problems };
	return {
		problems,
		config: {
			issuer,
			clientId,
			clientSecret,
			allowedEmails,
			authorizationUrl: `${issuer}/authorization`,
			tokenUrl: `${issuer}/token`,
			jwksUrl: `${issuer}/jwks`,
		},
	};
}

export function emailAllowed(email: unknown, allowed: string[]): boolean {
	return typeof email === "string" && allowed.includes(email.trim().toLowerCase());
}

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let s = "";
	for (const b of u8) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new AccessError("Malformed token");
	const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
	const raw = atob(padded);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

export function randomToken(bytes = 32): string {
	return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
	return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

export function authorizationUrl(config: AccessConfig, redirectUri: string, state: string, challenge: string, nonce: string): string {
	const url = new URL(config.authorizationUrl);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: config.clientId,
		redirect_uri: redirectUri,
		scope: "openid email",
		state,
		nonce,
		code_challenge: challenge,
		code_challenge_method: "S256",
	}).toString();
	return url.toString();
}

/** Swaps Access's one-time code for its ID token. */
export async function exchangeCode(
	config: AccessConfig,
	code: string,
	redirectUri: string,
	verifier: string,
	fetchImpl: FetchLike = (i, init) => fetch(i, init),
): Promise<string> {
	const response = await fetchImpl(config.tokenUrl, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: config.clientId,
			client_secret: config.clientSecret,
			code_verifier: verifier,
		}),
		redirect: "manual",
	});
	if (!response.ok) throw new AccessError(`Cloudflare Access refused the sign-in code (HTTP ${response.status})`);
	const body = (await response.json().catch(() => ({}))) as { id_token?: unknown };
	if (typeof body.id_token !== "string") throw new AccessError("Cloudflare Access sent no ID token");
	return body.id_token;
}

export interface IdClaims {
	iss: string;
	aud: string | string[];
	sub: string;
	email: string;
	exp: number;
	iat?: number;
	nbf?: number;
	nonce?: string;
	azp?: string;
}

const CLOCK_SKEW = 60;

/**
 * Checks an Access ID token. Only RS256 is accepted, the key must come from
 * the issuer's own JWKS, and every claim that matters is checked.
 */
export async function verifyIdToken(
	token: string,
	config: AccessConfig,
	expectedNonce: string,
	fetchImpl: FetchLike = (i, init) => fetch(i, init),
	now = Math.floor(Date.now() / 1000),
): Promise<IdClaims> {
	const parts = token.split(".");
	if (parts.length !== 3) throw new AccessError("Malformed token");
	let header: { alg?: string; kid?: string };
	let claims: IdClaims;
	try {
		header = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0])));
		claims = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1])));
	} catch {
		throw new AccessError("Malformed token");
	}
	if (header.alg !== "RS256") throw new AccessError("Unexpected token algorithm");

	const jwksResponse = await fetchImpl(config.jwksUrl, { method: "GET", headers: { Accept: "application/json" }, redirect: "manual" });
	if (!jwksResponse.ok) throw new AccessError("Could not load Cloudflare Access's signing keys");
	const jwks = (await jwksResponse.json().catch(() => ({}))) as { keys?: Array<JsonWebKey & { kid?: string; use?: string }> };
	const candidates = (jwks.keys ?? []).filter(
		(k) => k.kty === "RSA" && (!header.kid || k.kid === header.kid) && (!k.use || k.use === "sig"),
	);
	if (candidates.length === 0) throw new AccessError("No matching signing key");

	const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
	const signature = fromBase64url(parts[2]);
	let valid = false;
	for (const jwk of candidates) {
		const key = await crypto.subtle.importKey(
			"jwk",
			{ kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		);
		if (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed)) {
			valid = true;
			break;
		}
	}
	if (!valid) throw new AccessError("Bad token signature");

	if (claims.iss !== config.issuer) throw new AccessError("Token is from another issuer");
	const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (!audiences.includes(config.clientId)) throw new AccessError("Token is for another app");
	if (audiences.length > 1 && claims.azp !== config.clientId) throw new AccessError("Token is for another app");
	if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW < now) throw new AccessError("Token has expired");
	if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW > now) throw new AccessError("Token is not valid yet");
	if (typeof claims.iat === "number" && claims.iat - CLOCK_SKEW > now) throw new AccessError("Token is from the future");
	if (!expectedNonce || claims.nonce !== expectedNonce) throw new AccessError("Token does not match this sign-in");
	if (typeof claims.email !== "string" || !claims.email) throw new AccessError("Token has no email");
	return claims;
}
