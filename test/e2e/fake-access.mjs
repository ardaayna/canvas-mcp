// A tiny stand-in for a Cloudflare Access for SaaS (OIDC) app, for the end-to-end test.
// Sign-in is skipped: /authorization sends straight back with a code for the
// email set by /__login. /__mode makes the next ID token bad on purpose.
import http from "node:http";
import crypto from "node:crypto";
const port = Number(process.argv[2] ?? 9922);
const CLIENT_ID = process.env.ACCESS_CLIENT_ID;
const CLIENT_SECRET = process.env.ACCESS_CLIENT_SECRET;
const ISSUER = `http://127.0.0.1:${port}/cdn-cgi/access/sso/oidc/${CLIENT_ID}`;
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "e2e", use: "sig", alg: "RS256" };
const codes = new Map();
let email = "owner@example.edu";
let mode = "good";
const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function idToken(claims, key = privateKey, iss = ISSUER) {
	const now = Math.floor(Date.now() / 1000);
	const data = `${b64({ alg: "RS256", kid: "e2e", typ: "JWT" })}.${b64({ iss, aud: [CLIENT_ID], iat: now, exp: now + 300, sub: "e2e-user", ...claims })}`;
	return `${data}.${crypto.sign("sha256", Buffer.from(data), key).toString("base64url")}`;
}
const json = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
http.createServer((req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${port}`);
	const base = `/cdn-cgi/access/sso/oidc/${CLIENT_ID}`;
	if (url.pathname === "/__login") { email = url.searchParams.get("email"); mode = url.searchParams.get("mode") ?? "good"; return json(res, 200, { email, mode }); }
	if (url.pathname === `${base}/authorization`) {
		const p = url.searchParams;
		if (p.get("client_id") !== CLIENT_ID || p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256") return json(res, 400, { error: "invalid_request" });
		const code = crypto.randomBytes(16).toString("hex");
		codes.set(code, { challenge: p.get("code_challenge"), nonce: p.get("nonce"), redirect: p.get("redirect_uri"), email, mode });
		const back = new URL(p.get("redirect_uri"));
		back.searchParams.set("code", code);
		back.searchParams.set("state", p.get("state"));
		res.writeHead(302, { Location: back.toString() });
		return res.end();
	}
	if (url.pathname === `${base}/token` && req.method === "POST") {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const f = new URLSearchParams(body);
			const entry = codes.get(f.get("code"));
			codes.delete(f.get("code"));
			if (!entry || f.get("client_id") !== CLIENT_ID || f.get("client_secret") !== CLIENT_SECRET || f.get("redirect_uri") !== entry.redirect) return json(res, 400, { error: "invalid_grant" });
			if (crypto.createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") !== entry.challenge) return json(res, 400, { error: "invalid_grant", error_description: "PKCE" });
			const claims = { email: entry.email, nonce: entry.nonce };
			const token =
				entry.mode === "stranger-key" ? idToken(claims, stranger)
				: entry.mode === "wrong-issuer" ? idToken(claims, privateKey, "http://127.0.0.1:1/other")
				: entry.mode === "wrong-nonce" ? idToken({ ...claims, nonce: "nope" })
				: idToken(claims);
			json(res, 200, { access_token: "unused", token_type: "Bearer", id_token: token });
		});
		return;
	}
	if (url.pathname === `${base}/jwks`) return json(res, 200, { keys: [jwk] });
	json(res, 404, { error: "not found" });
}).listen(port, "127.0.0.1");
