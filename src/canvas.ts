/**
 * Read-only Canvas LMS REST client.
 *
 * Every request this file makes is a GET. There is no code path that sends
 * POST, PUT, PATCH or DELETE, and the method is hard-coded below rather than
 * taken from any argument.
 */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface CanvasClientOptions {
	baseUrl: string;
	token: string;
	fetch?: FetchLike;
	/** Stop following pagination after this many pages. */
	maxPages?: number;
	/** Allow plain http for a loopback base URL (local tests only). */
	allowInsecureLoopback?: boolean;
}

export type QueryValue = string | number | boolean | Array<string | number>;
export type Query = Record<string, QueryValue | undefined>;

export class CanvasError extends Error {
	readonly status?: number;
	constructor(message: string, status?: number) {
		super(message);
		this.name = "CanvasError";
		this.status = status;
	}
}

const PATH_PATTERN = /^\/api\/v1(\/[A-Za-z0-9_-]+)+$/;

/** A Canvas page "url" slug, like "week-3-notes". */
export function pageSlug(value: string): string {
	const text = String(value).trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/.test(text)) throw new CanvasError(`Not a valid Canvas page name: ${text.slice(0, 80)}`);
	return text;
}

/** Where Canvas may send a file download after its own /files/:id/download step. */
export function fileHostAllowed(host: string): boolean {
	const h = host.toLowerCase();
	return (
		h.endsWith(".inscloudgate.net") ||
		h.endsWith(".canvas-user-content.com") ||
		/^instructure-uploads[a-z0-9-]*\.s3([.-][a-z0-9-]+)*\.amazonaws\.com$/.test(h)
	);
}

// Course files, and the user files Canvas keeps for submissions, comments and discussion posts.
const DOWNLOAD_PATH = /^\/((courses|users|groups)\/[0-9]{1,20}\/)?files\/[0-9]{1,20}\/download$/;
const MAX_REDIRECTS = 4;

export interface Download {
	bytes: Uint8Array;
	contentType: string;
}
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Canvas ids are integers; "self" is allowed where the API documents it. */
export function canvasId(value: string | number, allowSelf = false): string {
	const text = String(value).trim();
	if (allowSelf && text === "self") return text;
	if (!/^[0-9]{1,20}$/.test(text)) throw new CanvasError(`Not a valid Canvas id: ${text}`);
	return text;
}

export function parseBaseUrl(raw: string, allowInsecureLoopback = false): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new CanvasError("CANVAS_BASE_URL is not a valid URL");
	}
	const loopback = LOOPBACK.has(url.hostname);
	if (url.protocol !== "https:" && !(allowInsecureLoopback && loopback && url.protocol === "http:")) {
		throw new CanvasError("CANVAS_BASE_URL must use https");
	}
	if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
		throw new CanvasError("CANVAS_BASE_URL must be just the site address, like https://canvas.example.edu");
	}
	return new URL(url.origin);
}

/** Returns the rel="next" URL from a Link header, if any. */
export function nextLink(header: string | null): string | undefined {
	if (!header) return undefined;
	for (const part of header.split(",")) {
		const match = part.match(/<([^>]+)>\s*;(.*)$/);
		if (match && /rel="?next"?/.test(match[2])) return match[1].trim();
	}
	return undefined;
}

export class CanvasClient {
	readonly base: URL;
	private readonly token: string;
	private readonly fetchImpl: FetchLike;
	private readonly maxPages: number;

	constructor(options: CanvasClientOptions) {
		if (!options.token) throw new CanvasError("CANVAS_TOKEN is not set");
		this.base = parseBaseUrl(options.baseUrl, options.allowInsecureLoopback);
		this.token = options.token;
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
		this.maxPages = options.maxPages ?? 10;
	}

	buildUrl(path: string, query: Query = {}): URL {
		if (!PATH_PATTERN.test(path)) throw new CanvasError(`Refusing unexpected Canvas path: ${path}`);
		const url = new URL(path, this.base);
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined) continue;
			if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, String(item));
			else url.searchParams.set(key, String(value));
		}
		return url;
	}

	/** Only same-site /api/v1/ URLs may receive the token. */
	private assertSameSite(url: URL): void {
		if (url.origin !== this.base.origin || !url.pathname.startsWith("/api/v1/")) {
			throw new CanvasError("Canvas pointed to a page outside the configured Canvas site; stopped.");
		}
	}

	private async request(url: URL): Promise<Response> {
		this.assertSameSite(url);
		const response = await this.fetchImpl(url.toString(), {
			method: "GET",
			headers: {
				Authorization: `Bearer ${this.token}`,
				Accept: "application/json",
				"User-Agent": "canvas-mcp-readonly/1.0",
			},
			redirect: "manual",
		});
		if (response.status >= 300 && response.status < 400) {
			throw new CanvasError(`Canvas answered with a redirect (${response.status}); stopped.`, response.status);
		}
		if (!response.ok) {
			const hint =
				response.status === 401
					? " The Canvas token is missing, expired or was deleted."
					: response.status === 403
						? " Canvas does not allow this account to see that."
						: response.status === 404
							? " Canvas could not find it."
							: "";
			// Pass on only Canvas's own short error message, never the raw body.
			let detail = "";
			try {
				const text = (await response.text()).slice(0, 2000);
				const parsed = JSON.parse(text) as { errors?: Array<{ message?: string }> | Record<string, unknown> };
				const msgs = Array.isArray(parsed.errors) ? parsed.errors.map((e) => e.message).filter(Boolean) : [];
				if (msgs.length) detail = ` Canvas says: ${String(msgs[0]).slice(0, 160)}`;
			} catch {
				detail = " (Canvas sent a non-JSON page, which usually means a firewall or block page.)";
			}
			throw new CanvasError(`Canvas returned HTTP ${response.status}.${hint}${detail}`, response.status);
		}
		return response;
	}

	/**
	 * GET a course file's bytes. Starts only at this Canvas site's own
	 * /files/:id/download address, follows redirects by hand only to
	 * Instructure's file hosts over https, sends the token only to this Canvas
	 * site, and stops past maxBytes.
	 */
	async download(fileUrl: string, maxBytes: number): Promise<Download> {
		let url: URL;
		try {
			url = new URL(fileUrl, this.base);
		} catch {
			throw new CanvasError("Canvas gave a file address that could not be read.");
		}
		if (url.origin !== this.base.origin || !DOWNLOAD_PATH.test(url.pathname) || url.username || url.password) {
			throw new CanvasError("Canvas gave a file address outside its own download path; stopped.");
		}
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			const onCanvas = url.origin === this.base.origin;
			const headers: Record<string, string> = { "User-Agent": "canvas-mcp-readonly/1.0" };
			if (onCanvas) headers.Authorization = `Bearer ${this.token}`;
			const response = await this.fetchImpl(url.toString(), { method: "GET", headers, redirect: "manual" });
			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get("Location");
				await response.body?.cancel();
				if (!location) throw new CanvasError("Canvas sent a file redirect with no address; stopped.");
				const next = new URL(location, url);
				const sameCanvas = next.origin === this.base.origin && DOWNLOAD_PATH.test(next.pathname);
				if (next.username || next.password || (!sameCanvas && !(next.protocol === "https:" && fileHostAllowed(next.hostname)))) {
					throw new CanvasError("Canvas sent the file download somewhere other than its file servers; stopped.");
				}
				url = next;
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel();
				const hint = response.status === 401 || response.status === 403 ? " Canvas does not let this account open that file." : "";
				throw new CanvasError(`Canvas returned HTTP ${response.status} for the file.${hint}`, response.status);
			}
			const declared = Number(response.headers.get("Content-Length") ?? "0");
			if (declared > maxBytes) {
				await response.body?.cancel();
				throw new CanvasError(`The file is larger than ${Math.round(maxBytes / 1_000_000)} MB, so it was not read.`);
			}
			const bytes = await readCapped(response, maxBytes);
			return { bytes, contentType: (response.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase() };
		}
		throw new CanvasError("Canvas redirected the file download too many times; stopped.");
	}

	async get<T>(path: string, query: Query = {}): Promise<T> {
		const response = await this.request(this.buildUrl(path, query));
		return (await response.json()) as T;
	}

	/** GET a list endpoint and follow Link: rel="next" pagination. */
	async list<T>(path: string, query: Query = {}): Promise<T[]> {
		let url: URL | undefined = this.buildUrl(path, { per_page: 100, ...query });
		const items: T[] = [];
		for (let page = 0; url && page < this.maxPages; page++) {
			const response = await this.request(url);
			const body = (await response.json()) as T[] | Record<string, unknown>;
			if (!Array.isArray(body)) throw new CanvasError(`Expected a list from ${path}`);
			items.push(...body);
			const next = nextLink(response.headers.get("Link"));
			url = next ? new URL(next, this.base) : undefined;
		}
		return items;
	}
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
	if (!response.body) return new Uint8Array(0);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new CanvasError(`The file is larger than ${Math.round(maxBytes / 1_000_000)} MB, so it was not read.`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}
