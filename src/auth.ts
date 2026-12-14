/**
 * The connector's OAuth sign-in. Claude registers and is sent here; after a
 * consent page, the person signs in with Cloudflare Access (the only way in),
 * and only an email on ALLOWED_EMAILS gets a token. Only clients that send
 * their tokens back to an allowed host (claude.ai by default) are accepted.
 */
import {
	AuthorizationError,
	CimdFetchError,
	authorizationErrorRedirect,
	type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import {
	AccessError,
	accessConfig,
	authorizationUrl,
	emailAllowed,
	exchangeCode,
	pkceChallenge,
	randomToken,
	verifyIdToken,
	type FetchLike,
} from "./access.ts";

export const SCOPE = "canvas:read";

export function allowedRedirectHosts(env: Env): string[] {
	return String(env.ALLOWED_REDIRECT_HOSTS ?? "claude.ai,claude.com")
		.split(",")
		.map((h) => h.trim().toLowerCase())
		.filter(Boolean);
}

export function redirectAllowed(redirectUri: string, allowed: string[]): boolean {
	try {
		const url = new URL(redirectUri);
		return url.protocol === "https:" && allowed.includes(url.hostname.toLowerCase());
	} catch {
		return false;
	}
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const PAGE_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
};

const STYLE = `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}
button{padding:.5rem 1rem;font-size:1rem;margin-right:.5rem}
.note{color:#555;font-size:.9rem}</style>`;

/**
 * formTargets: origins the form may end up at after its POST redirects
 * (Cloudflare Access, and Claude for Deny), which CSP form-action covers.
 */
export function page(title: string, body: string, status = 200, headers?: Headers, formTargets: string[] = []): Response {
	const h = new Headers(PAGE_HEADERS);
	headers?.forEach((value, key) => {
		if (key.toLowerCase() === "set-cookie") h.append(key, value);
		else h.set(key, value);
	});
	const targets = ["'self'", ...formTargets].join(" ");
	h.set("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; form-action ${targets}; frame-ancestors 'none'`);
	return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title>${STYLE}${body}`, {
		status,
		headers: h,
	});
}

export function consentPage(details: ConsentDescription, handle: string): string {
	const origin = details.clientDomain
		? `Published by <strong>${escape(details.clientDomain)}</strong>.`
		: "This app registered itself, so its name is not verified.";
	return `<h1>Allow ${escape(details.clientName)} to read your Canvas?</h1>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
<p>It can only <strong>read</strong> your courses, assignments, submissions, grades and announcements, and course content in classes where you are only a student. It cannot change or submit anything.</p>
<p>Next you'll sign in with Cloudflare Access.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<p><button name="decision" value="approve">Continue</button><button name="decision" value="deny">Deny</button></p>
</form>
<p class="note">If you didn't just start connecting Canvas yourself, press Deny.</p>`;
}

function errorResponse(error: unknown): Response {
	if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
	if (error instanceof AuthorizationError) {
		return page("Can't connect", `<h1>Can't connect</h1><p>${escape(error.description)}</p><p>Start connecting again from Claude.</p>`, 400);
	}
	if (error instanceof CimdFetchError) {
		return page("Can't connect", "<h1>Can't connect</h1><p>This app could not be verified.</p>", 400);
	}
	throw error;
}

function notSetUp(problems: string[]): Response {
	console.error(JSON.stringify({ event: "access_not_configured", problems }));
	return page(
		"Not set up",
		"<h1>Sign-in is not set up yet</h1><p>The Cloudflare Access settings on this Worker are missing or wrong, so nobody can connect. See SETUP.md.</p>",
		503,
	);
}

export function callbackUrl(request: Request, env: Env): string {
	const origin = env.PUBLIC_URL ? new URL(env.PUBLIC_URL).origin : new URL(request.url).origin;
	return `${origin}/callback`;
}

interface UpstreamData {
	verifier: string;
	nonce: string;
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
	const oauth = env.OAUTH_PROVIDER;
	const allowed = allowedRedirectHosts(env);
	const { config, problems } = accessConfig(env);
	try {
		if (!config) return notSetUp(problems);
		if (request.method === "GET") {
			const authRequest = await oauth.parseAuthRequest(request);
			const details = await oauth.describeConsent(authRequest);
			if (!redirectAllowed(details.redirectUri, allowed)) {
				return page("Not allowed", `<h1>Not allowed</h1><p>This connector only works with ${escape(allowed.join(", "))}.</p>`, 403);
			}
			const consent = await oauth.beginConsent(authRequest);
			const targets = [new URL(config.authorizationUrl).origin, new URL(details.redirectUri).origin];
			return page(`Allow ${details.clientName}?`, consentPage(details, consent.handle), 200, consent.headers, targets);
		}

		if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

		const form = await request.formData();
		const handle = String(form.get("handle") ?? "");
		if (form.get("decision") !== "approve") {
			const denied = await oauth.denyConsent(request, handle);
			denied.headers.set("Location", denied.redirectTo);
			return new Response(null, { status: 302, headers: denied.headers });
		}

		const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
		if (!redirectAllowed(approved.request.redirectUri, allowed)) {
			return page("Not allowed", "<h1>Not allowed</h1>", 403);
		}
		const data: UpstreamData = { verifier: randomToken(48), nonce: randomToken(24) };
		const { state, headers } = await oauth.beginUpstream(approved.request, { data, headers: approved.headers });
		headers.set("Location", authorizationUrl(config, callbackUrl(request, env), state, await pkceChallenge(data.verifier), data.nonce));
		return new Response(null, { status: 302, headers });
	} catch (error) {
		return errorResponse(error);
	}
}

/** Where Cloudflare Access sends the browser back after sign-in. */
export async function handleCallback(request: Request, env: Env, fetchImpl?: FetchLike): Promise<Response> {
	if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
	const oauth = env.OAUTH_PROVIDER;
	const { config, problems } = accessConfig(env);
	try {
		if (!config) return notSetUp(problems);
		const { request: original, data, headers } = await oauth.finishUpstream<UpstreamData>(request);
		if (!redirectAllowed(original.redirectUri, allowedRedirectHosts(env))) return page("Not allowed", "<h1>Not allowed</h1>", 403);
		const params = new URL(request.url).searchParams;
		const refuse = (reason: string, log: Record<string, unknown> = {}) => {
			console.warn(JSON.stringify({ event: "access_sign_in_refused", reason, ...log }));
			headers.set("Location", authorizationErrorRedirect(original, "access_denied", reason));
			return new Response(null, { status: 302, headers });
		};
		const code = params.get("code");
		if (params.get("error") || !code) return refuse("Cloudflare Access sign-in did not finish");

		let email: string;
		try {
			const idToken = await exchangeCode(config, code, callbackUrl(request, env), data.verifier, fetchImpl);
			const claims = await verifyIdToken(idToken, config, data.nonce, fetchImpl);
			email = claims.email.trim().toLowerCase();
		} catch (error) {
			if (error instanceof AccessError) return refuse("Cloudflare Access sign-in could not be verified", { detail: error.message });
			throw error;
		}
		if (!emailAllowed(email, config.allowedEmails)) return refuse("This account is not allowed to use this connector");

		const { redirectTo } = await oauth.completeAuthorization({
			request: original,
			userId: email,
			metadata: {},
			scope: [SCOPE],
			props: { email },
		});
		console.log(JSON.stringify({ event: "access_sign_in_ok", client: original.clientId }));
		headers.set("Location", redirectTo);
		return new Response(null, { status: 302, headers });
	} catch (error) {
		return errorResponse(error);
	}
}
