import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { CanvasClient, CanvasError } from "../src/canvas.ts";
import { MAX_IMAGE_BYTES, base64Plain, fetchRawFile, rawFileContent, safeMimeType, toBase64 } from "../src/raw.ts";

// These tests load only modules with no outside packages, so they run on a bare Node.

type Call = { url: string; init: RequestInit };
type Reply = { body?: unknown; raw?: BodyInit; status?: number; headers?: Record<string, string> };

const BASE = "https://canvas.example.edu";
const STUDENT = [{ type: "student", role: "StudentEnrollment", enrollment_state: "active" }];
const GRADER_TOO = [...STUDENT, { type: "ta", role: "Grader", enrollment_state: "active" }];

function fake(routes: Record<string, (url: URL) => Reply>) {
	const calls: Call[] = [];
	const fetch = async (input: string, init: RequestInit) => {
		calls.push({ url: input, init });
		const url = new URL(input);
		const route = routes[`${url.origin}${url.pathname}`] ?? (url.origin === BASE ? routes[url.pathname] : undefined);
		if (!route) return new Response("{}", { status: 404 });
		const r = route(url);
		const raw = r.raw ?? JSON.stringify(r.body);
		return new Response(r.status && r.status >= 300 && r.status < 400 ? null : raw, {
			status: r.status ?? 200,
			headers: { "Content-Type": "application/json", ...r.headers },
		});
	};
	const client = new CanvasClient({ baseUrl: BASE, token: "secret-token", fetch });
	return { client, calls };
}

function course(id: number, enrollments: unknown) {
	return { [`/api/v1/courses/${id}`]: () => ({ body: { id, name: `Course ${id}`, enrollments } }) };
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const fromBase64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

// A small gzip-looking archive: the gzip magic bytes, then arbitrary binary including zeros and 0xff.
const TGZ = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0xff, ...randomBytes(3000)]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(200)]);

test("base64: the plain fallback matches Node's encoder, also across chunk edges and on a slice", () => {
	for (const n of [0, 1, 2, 3, 0x8000 - 1, 0x8000, 0x8000 + 1, 100_000]) {
		const b = new Uint8Array(randomBytes(n));
		const expected = Buffer.from(b).toString("base64");
		assert.equal(base64Plain(b), expected, String(n));
		assert.equal(toBase64(b), expected, String(n));
	}
	const whole = new Uint8Array(randomBytes(50));
	const slice = whole.subarray(7, 40);
	assert.equal(toBase64(slice), Buffer.from(slice).toString("base64"));
	assert.equal(base64Plain(slice), Buffer.from(slice).toString("base64"));
});

test("safeMimeType keeps plain types and falls back for odd ones", () => {
	assert.equal(safeMimeType("Application/X-Gzip; charset=binary"), "application/x-gzip");
	assert.equal(safeMimeType(null, "image/png"), "image/png");
	assert.equal(safeMimeType("text/html\r\nX-Evil: 1"), "application/octet-stream");
	assert.equal(safeMimeType("", undefined, "nonsense"), "application/octet-stream");
});

test("a submitted .tgz comes back byte for byte as an embedded file", async () => {
	const { client, calls } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/assignments/5/submissions/self": () => ({
			body: { attachments: [{ id: 91, display_name: "final project.tgz", "content-type": "application/x-gzip", size: TGZ.length, url: `${BASE}/files/91/download?verifier=v` }] },
		}),
		"/files/91/download": () => ({ status: 302, headers: { Location: "https://x.inscloudgate.net/f/91?sig=1" } }),
		"https://x.inscloudgate.net/f/91": () => ({ raw: TGZ, headers: { "Content-Type": "application/octet-stream" } }),
	});
	const content = await rawFileContent(await fetchRawFile(client, "7", "submission", "91", "5"));
	assert.equal(content.length, 2);
	assert.equal(content[0].type, "text");
	const summary = JSON.parse((content[0] as any).text);
	assert.equal(summary.name, "final project.tgz");
	assert.equal(summary.bytes, TGZ.length);
	assert.equal(summary.sha256, sha(TGZ));
	assert.equal(summary.mime_type, "application/x-gzip");
	const block = content[1] as any;
	assert.equal(block.type, "resource");
	assert.equal(block.resource.mimeType, "application/x-gzip");
	assert.equal(block.resource.uri, "canvas://courses/7/files/91/final%20project.tgz");
	assert.deepEqual(fromBase64(block.resource.blob), TGZ);
	for (const c of calls) {
		assert.equal(c.init.method, "GET");
		const auth = (c.init.headers as Record<string, string>).Authorization;
		if (new URL(c.url).origin !== BASE) assert.equal(auth, undefined);
	}
});

test("a course picture comes back as an image block", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/files/30": () => ({ body: { id: 30, display_name: "diagram.png", "content-type": "image/png", size: PNG.length, url: `${BASE}/files/30/download` } }),
		"/files/30/download": () => ({ raw: PNG, headers: { "Content-Type": "image/png" } }),
	});
	const content = await rawFileContent(await fetchRawFile(client, "7", "course", "30"));
	const block = content[1] as any;
	assert.equal(block.type, "image");
	assert.equal(block.mimeType, "image/png");
	assert.deepEqual(fromBase64(block.data), PNG);
	assert.equal(JSON.parse((content[0] as any).text).sent_as, "image");
});

test("a picture over the image limit, or an image kind Claude can't see, goes as a file", async () => {
	const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/files/31": () => ({ body: { id: 31, display_name: "huge.png", "content-type": "image/png", size: big.length, url: `${BASE}/files/31/download` } }),
		"/files/31/download": () => ({ raw: big, headers: { "Content-Type": "image/png" } }),
		"/api/v1/courses/7/files/32": () => ({ body: { id: 32, display_name: "scan.tiff", "content-type": "image/tiff", size: 4, url: `${BASE}/files/32/download` } }),
		"/files/32/download": () => ({ raw: new Uint8Array([1, 2, 3, 4]), headers: { "Content-Type": "image/tiff" } }),
	});
	assert.equal((await rawFileContent(await fetchRawFile(client, "7", "course", "31")))[1].type, "resource");
	assert.equal((await rawFileContent(await fetchRawFile(client, "7", "course", "32")))[1].type, "resource");
});

test("a discussion reply's file is sent only when Canvas lists it on that topic", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/discussion_topics/9": () => ({ body: { id: 9, attachments: [] } }),
		"/api/v1/courses/7/discussion_topics/9/view": () => ({
			body: { view: [{ id: 100, attachment: { id: 77, display_name: "intro.zip", size: 3, url: `${BASE}/users/1/files/77/download` } }] },
		}),
		"/users/1/files/77/download": () => ({ raw: new Uint8Array([80, 75, 3]), headers: { "Content-Type": "application/zip" } }),
	});
	const content = await rawFileContent(await fetchRawFile(client, "7", "discussion", "77", "9"));
	assert.equal((content[1] as any).resource.mimeType, "application/zip");
	await assert.rejects(fetchRawFile(client, "7", "discussion", "78", "9"), /does not list a file 78/);
});

test("refuses before any file request in a course where you're also a grader", async () => {
	const { client, calls } = fake({
		...course(8, GRADER_TOO),
		"/api/v1/courses/8/files/30": () => ({ body: { id: 30, display_name: "secret.tgz", size: 3, url: `${BASE}/files/30/download` } }),
	});
	await assert.rejects(fetchRawFile(client, "8", "course", "30"), /only role is student/);
	await assert.rejects(fetchRawFile(client, "8", "submission", "30", "1"), /only role is student/);
	assert.ok(calls.every((c) => new URL(c.url).pathname === "/api/v1/courses/8"), JSON.stringify(calls.map((c) => c.url)));
});

test("locked files and files over 10 MB come back as a note, with no download", async () => {
	const { client, calls } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/files/40": () => ({ body: { id: 40, display_name: "locked.tgz", size: 3, locked_for_user: true, url: `${BASE}/files/40/download` } }),
		"/api/v1/courses/7/files/41": () => ({ body: { id: 41, display_name: "big.tgz", size: 10_000_001, url: `${BASE}/files/41/download` } }),
	});
	const locked = await rawFileContent(await fetchRawFile(client, "7", "course", "40"));
	assert.equal(locked.length, 1);
	assert.match((locked[0] as any).text, /locked/);
	const big = await rawFileContent(await fetchRawFile(client, "7", "course", "41"));
	assert.equal(big.length, 1);
	assert.match((big[0] as any).text, /larger than 10 MB/);
	assert.ok(calls.every((c) => !c.url.includes("download")));
});

test("a download that grows past 10 MB is stopped", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/files/42": () => ({ body: { id: 42, display_name: "lies.tgz", size: 10, url: `${BASE}/files/42/download` } }),
		"/files/42/download": () => ({ raw: new Uint8Array(10_000_001), headers: { "Content-Type": "application/x-gzip" } }),
	});
	await assert.rejects(fetchRawFile(client, "7", "course", "42"), CanvasError);
});

test("odd download addresses and redirects are refused, and bad ids never reach Canvas", async () => {
	const { client, calls } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/files/50": () => ({ body: { id: 50, display_name: "x.tgz", size: 3, url: "https://evil.example/files/50/download" } }),
		"/api/v1/courses/7/files/51": () => ({ body: { id: 51, display_name: "y.tgz", size: 3, url: `${BASE}/api/v1/users/self` } }),
		"/api/v1/courses/7/files/52": () => ({ body: { id: 52, display_name: "z.tgz", size: 3, url: `${BASE}/files/52/download` } }),
		"/files/52/download": () => ({ status: 302, headers: { Location: "https://attacker.example/steal" } }),
	});
	await assert.rejects(fetchRawFile(client, "7", "course", "50"), /outside its own download path/);
	await assert.rejects(fetchRawFile(client, "7", "course", "51"), /outside its own download path/);
	await assert.rejects(fetchRawFile(client, "7", "course", "52"), /somewhere other than its file servers/);
	await assert.rejects(fetchRawFile(client, "7", "course", "../1"), CanvasError);
	await assert.rejects(fetchRawFile(client, "7", "submission", "91"), /give item_id/);
	assert.ok(calls.every((c) => !c.url.includes("attacker") && !c.url.includes("evil")));
	assert.ok(calls.every((c) => c.init.method === "GET"));
});
