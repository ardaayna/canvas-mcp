import { OAuthProvider, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { CanvasClient } from "./canvas.ts";
import { accessConfig, emailAllowed } from "./access.ts";
import { allowedRedirectHosts, handleAuthorize, handleCallback, redirectAllowed, SCOPE } from "./auth.ts";
import type { MarkdownConverter } from "./extract.ts";
import { buildServer } from "./tools.ts";

const apiHandler = {
	async fetch(request: Request, env: Env, ctx: OAuthResourceContext<{ email?: string }>): Promise<Response> {
		// Checked on every call: a token from before Access (no email), or for an
		// email since removed from ALLOWED_EMAILS, or with Access unset, is refused.
		const { config } = accessConfig(env);
		if (!config || !ctx.auth.scope.includes(SCOPE) || !emailAllowed(ctx.props?.email, config.allowedEmails)) {
			return new Response("Forbidden", { status: 403 });
		}
		const getClient = () =>
			new CanvasClient({
				baseUrl: env.CANVAS_BASE_URL,
				token: env.CANVAS_TOKEN ?? "",
				allowInsecureLoopback: env.ALLOW_LOOPBACK_CANVAS === "true",
			});
		const converter = (env as { AI?: MarkdownConverter }).AI;
		const handler = createMcpHandler(() => buildServer(getClient, { converter }), { route: "/mcp" });
		return handler(request, env, ctx);
	},
};

const defaultHandler = {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/authorize") return handleAuthorize(request, env);
		if (url.pathname === "/callback") return handleCallback(request, env);
		if (url.pathname === "/") {
			return new Response(`Read-only Canvas connector. In Claude, add ${url.origin}/mcp as a custom connector.\n`, {
				headers: { "Content-Type": "text/plain; charset=utf-8" },
			});
		}
		return new Response("Not found", { status: 404 });
	},
};

// One provider per public origin. The resource URL must match the address Claude uses.
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string, env: Env): OAuthProvider<Env> {
	let provider = providers.get(origin);
	if (!provider) {
		const allowed = allowedRedirectHosts(env);
		provider = new OAuthProvider<Env>({
			apiRoute: "/mcp",
			apiHandler: apiHandler as never,
			defaultHandler,
			authorizeEndpoint: "/authorize",
			tokenEndpoint: "/token",
			clientRegistrationEndpoint: "/register",
			clientIdMetadataDocumentEnabled: true,
			scopesSupported: [SCOPE],
			requiredScopes: [SCOPE],
			resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
			accessTokenTTL: 3600,
			refreshTokenTTL: 180 * 86_400,
			refreshTokenIdleTTL: 30 * 86_400,
			clientRegistrationTTL: 30 * 86_400,
			clientRegistrationCallback: ({ clientMetadata }) => {
				const uris = Array.isArray(clientMetadata.redirect_uris) ? clientMetadata.redirect_uris : [];
				if (uris.length === 0 || !uris.every((u) => typeof u === "string" && redirectAllowed(u, allowed))) {
					return { code: "invalid_redirect_uri", description: "This connector only accepts Claude." };
				}
			},
		});
		providers.set(origin, provider);
	}
	return provider;
}

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const origin = env.PUBLIC_URL ? new URL(env.PUBLIC_URL).origin : new URL(request.url).origin;
		return providerFor(origin, env).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
