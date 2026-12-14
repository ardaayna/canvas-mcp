// Secrets are not in wrangler.jsonc, so they are declared here.
interface Env {
	CANVAS_TOKEN?: string;
	/** From the Cloudflare Access for SaaS (OIDC) app: its Issuer. */
	ACCESS_ISSUER?: string;
	/** From the Access for SaaS app: its Client ID. */
	ACCESS_CLIENT_ID?: string;
	/** From the Access for SaaS app: its Client secret. */
	ACCESS_CLIENT_SECRET?: string;
	/** Comma-separated emails allowed to connect, checked after Access signs them in. */
	ALLOWED_EMAILS?: string;
	/** Optional: the public address, if you put the Worker on your own domain. */
	PUBLIC_URL?: string;
	/** Local tests only. Never set in production. */
	ALLOW_LOOPBACK_CANVAS?: string;
	ALLOW_LOOPBACK_ACCESS?: string;
	OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
}
