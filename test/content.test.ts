import { test } from "node:test";
import assert from "node:assert/strict";
import { strToU8, zipSync } from "fflate";
import { CanvasClient, CanvasError, fileHostAllowed, pageSlug } from "../src/canvas.ts";
import { getPage, getSyllabus, listFiles, listModules, listPages, readFile, windowText } from "../src/content.ts";
import { extractText, kindOf } from "../src/extract.ts";
import { checkEnrollments, requireStudent } from "../src/roles.ts";

type Call = { url: string; init: RequestInit };
type Reply = { body?: unknown; raw?: BodyInit; status?: number; headers?: Record<string, string> };

const BASE = "https://canvas.example.edu";
const STUDENT = [{ type: "student", role: "StudentEnrollment", enrollment_state: "active" }];

/** A fake Canvas keyed by full URL without query, or by path on the Canvas site. */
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

function course(id: number, enrollments: unknown, extra: Record<string, unknown> = {}) {
	return { [`/api/v1/courses/${id}`]: () => ({ body: { id, name: `Course ${id}`, enrollments, ...extra } }) };
}

// ---- role gate ----

test("role gate: an active student enrollment is allowed", () => {
	assert.equal(checkEnrollments(STUDENT).allowed, true);
	assert.equal(checkEnrollments([{ type: "student" }]).allowed, true);
	assert.equal(checkEnrollments([{ type: "StudentEnrollment" }]).allowed, true);
});

test("role gate: TA, grader, teacher, designer and observer are refused", () => {
	for (const e of [
		{ type: "ta", role: "TaEnrollment" },
		{ type: "ta", role: "Grader" },
		{ type: "teacher", role: "TeacherEnrollment" },
		{ type: "designer", role: "DesignerEnrollment" },
		{ type: "observer", role: "ObserverEnrollment" },
	]) {
		const check = checkEnrollments([{ ...e, enrollment_state: "active" }]);
		assert.equal(check.allowed, false, JSON.stringify(e));
	}
	assert.deepEqual(checkEnrollments([{ type: "ta", role: "Grader" }]).roles, ["Grader"]);
	assert.deepEqual(checkEnrollments([{ type: "ta", role: "TaEnrollment" }]).roles, ["TA"]);
});

test("role gate: student plus any other role in the same course is refused", () => {
	const check = checkEnrollments([...STUDENT, { type: "ta", role: "Grader", enrollment_state: "active" }]);
	assert.equal(check.allowed, false);
	assert.deepEqual(check.roles.sort(), ["Grader", "student"]);
});

test("role gate: custom student-type roles, test student and no enrollment are refused", () => {
	assert.equal(checkEnrollments([{ type: "student", role: "Peer Tutor" }]).allowed, false);
	assert.equal(checkEnrollments([{ type: "student", role: "StudentViewEnrollment" }]).allowed, false);
	assert.equal(checkEnrollments([{ type: "StudentViewEnrollment" }]).allowed, false);
	assert.equal(checkEnrollments([]).allowed, false);
	assert.equal(checkEnrollments(undefined).allowed, false);
});

test("role gate: only current enrollments count", () => {
	assert.equal(checkEnrollments([...STUDENT, { type: "ta", enrollment_state: "deleted" }]).allowed, true);
	assert.equal(checkEnrollments([...STUDENT, { type: "ta", enrollment_state: "completed" }]).allowed, true, "a finished TA role does not count while a student one is active");
});

test("requireStudent asks Canvas on every call, with no caching", async () => {
	let enrollments: unknown = STUDENT;
	const { client, calls } = fake({ "/api/v1/courses/5": () => ({ body: { id: 5, enrollments } }) });
	await requireStudent(client, "5");
	enrollments = [{ type: "ta", role: "Grader", enrollment_state: "active" }];
	await assert.rejects(requireStudent(client, "5"), /only role is student[\s\S]*Grader/);
	assert.equal(calls.length, 2);
});

test("every content tool refuses a mixed-role course before reading any content", async () => {
	const mixed = [...STUDENT, { type: "ta", role: "Grader", enrollment_state: "active" }];
	const { client, calls } = fake(course(8, mixed, { syllabus_body: "<p>grader key</p>" }));
	const attempts = [
		() => listModules(client, "8"),
		() => listPages(client, "8"),
		() => getPage(client, "8", "week-1"),
		() => getSyllabus(client, "8"),
		() => listFiles(client, "8"),
		() => readFile(client, "8", "30"),
	];
	for (const attempt of attempts) {
		await assert.rejects(attempt(), (error: unknown) => error instanceof CanvasError && !/grader key/.test(error.message));
	}
	assert.ok(calls.every((c) => new URL(c.url).pathname === "/api/v1/courses/8"), JSON.stringify(calls.map((c) => c.url)));
	assert.ok(calls.every((c) => c.init.method === "GET"));
});

// ---- content tools ----

test("modules, pages, a page and the syllabus read for a student course", async () => {
	const { client } = fake({
		...course(7, STUDENT, { syllabus_body: "<h2>Grading</h2><p>Final 40%</p>" }),
		"/api/v1/courses/7/modules": () => ({
			body: [{ id: 1, name: "Week 1", items: [{ id: 2, title: "Site", type: "ExternalUrl", external_url: "https://example.org/x", html_url: "https://evil.example/x" }] }],
		}),
		"/api/v1/courses/7/pages": (url) => ({ body: [{ url: "week-1", title: "Week 1", html_url: "/courses/7/pages/week-1", search: url.searchParams.get("search_term") }] }),
		"/api/v1/courses/7/pages/week-1": () => ({ body: { url: "week-1", title: "Week 1", body: "<p>Read chapter 2.</p><script>x()</script>" } }),
		"/api/v1/courses/7/front_page": () => ({ body: { url: "home", title: "Home", body: "<p>Welcome</p>" } }),
	});
	const mods = await listModules(client, "7");
	assert.equal(mods[0].items[0].external_url, "https://example.org/x");
	assert.equal(mods[0].items[0].html_url, null, "links off the Canvas site are dropped");
	const pages = await listPages(client, "7");
	assert.equal(pages[0].html_url, `${BASE}/courses/7/pages/week-1`);
	const page = await getPage(client, "7", "week-1");
	assert.equal(page[0].text, "Read chapter 2.");
	assert.equal((await getPage(client, "7", "front_page"))[0].text, "Welcome");
	const syllabus = await getSyllabus(client, "7");
	assert.match(syllabus[0].text as string, /Grading\nFinal 40%/);
});

test("page names are checked before they reach a URL", async () => {
	assert.equal(pageSlug("week-3_notes"), "week-3_notes");
	for (const bad of ["../x", "a/b", "a?b", "", "-x", "a b"]) assert.throws(() => pageSlug(bad), CanvasError, bad);
	const { client, calls } = fake(course(7, STUDENT));
	await assert.rejects(getPage(client, "7", "../../users/self"), CanvasError);
	assert.equal(calls.length, 1, "only the role check ran");
});

test("long text comes in windows with next_offset", () => {
	const full = "x".repeat(45_000);
	const first = windowText(full);
	assert.equal(first.text.length, 20_000);
	assert.equal(first.next_offset, 20_000);
	const last = windowText(full, 40_000);
	assert.equal(last.text.length, 5_000);
	assert.equal(last.next_offset, null);
	assert.equal(windowText(full, 99_999).text, "");
});

// ---- file download ----

function fileRoutes(url: string, size = 20, contentType = "text/plain", name = "notes.txt") {
	return {
		...course(7, STUDENT),
		"/api/v1/courses/7/files/30": () => ({ body: { id: 30, display_name: name, "content-type": contentType, size, url } }),
	};
}

test("a file is read through Canvas's download redirect, with the token only on the Canvas site", async () => {
	const { client, calls } = fake({
		...fileRoutes(`${BASE}/files/30/download?verifier=abc`),
		"/files/30/download": () => ({ status: 302, headers: { Location: "https://cluster1.inscloudgate.net/files/30/x?sig=1" } }),
		"https://cluster1.inscloudgate.net/files/30/x": () => ({ raw: "hello notes", headers: { "Content-Type": "text/plain" } }),
	});
	const result = await readFile(client, "7", "30");
	assert.equal(result[0].text, "hello notes");
	assert.ok(calls.every((c) => c.init.method === "GET" && c.init.redirect === "manual"));
	for (const c of calls) {
		const auth = (c.init.headers as Record<string, string>).Authorization;
		if (new URL(c.url).origin === BASE) assert.equal(auth, "Bearer secret-token");
		else assert.equal(auth, undefined, `token must not go to ${c.url}`);
	}
});

test("file downloads refuse other hosts, plain http and addresses outside the download path", async () => {
	for (const location of ["https://evil.example/f", "http://cluster1.inscloudgate.net/f", "https://inscloudgate.net.evil.example/f", "https://user:pw@cluster1.inscloudgate.net/f"]) {
		const { client, calls } = fake({
			...fileRoutes(`${BASE}/files/30/download`),
			"/files/30/download": () => ({ status: 302, headers: { Location: location } }),
		});
		await assert.rejects(readFile(client, "7", "30"), /other than its file servers/, location);
		assert.ok(!calls.some((c) => !c.url.startsWith(BASE)), location);
	}
	for (const url of ["https://evil.example/files/30/download", `${BASE}/api/v1/users/self`, `${BASE}/files/30/download/../../x`]) {
		const { client } = fake(fileRoutes(url));
		await assert.rejects(readFile(client, "7", "30"), CanvasError, url);
	}
	assert.equal(fileHostAllowed("instructure-uploads.s3.amazonaws.com"), true);
	assert.equal(fileHostAllowed("instructure-uploads-eu.s3.eu-west-1.amazonaws.com"), true);
	assert.equal(fileHostAllowed("evil.s3.amazonaws.com"), false);
});

test("file size is capped, by Canvas's listed size and while reading", async () => {
	const big = fake(fileRoutes(`${BASE}/files/30/download`, 50_000_000));
	const listed = await readFile(big.client, "7", "30");
	assert.match(String(listed[0].note), /larger than 10 MB/);
	assert.equal(big.calls.length, 2, "nothing was downloaded");

	const lying = fake({
		...fileRoutes(`${BASE}/files/30/download`, 10),
		"/files/30/download": () => ({ raw: new Uint8Array(10_500_000), headers: { "Content-Type": "text/plain" } }),
	});
	await assert.rejects(readFile(lying.client, "7", "30"), /larger than 10 MB/);
});

test("too many redirects stop the download", async () => {
	const { client } = fake({
		...fileRoutes(`${BASE}/files/30/download`),
		"/files/30/download": () => ({ status: 302, headers: { Location: `${BASE}/files/30/download` } }),
	});
	await assert.rejects(readFile(client, "7", "30"), /too many times/);
});

// ---- text extraction ----

test("file kinds are recognised from the name or type", () => {
	assert.equal(kindOf("a.PDF", ""), "pdf");
	assert.equal(kindOf("a", "application/pdf"), "pdf");
	assert.equal(kindOf("lab.py", "application/octet-stream"), "text");
	assert.equal(kindOf("x.docx", ""), "docx");
	assert.equal(kindOf("x.pptx", ""), "pptx");
	assert.equal(kindOf("photo.jpg", "image/jpeg"), "other");
});

test("Word and PowerPoint text is read locally", async () => {
	const docx = zipSync({
		"word/document.xml": strToU8('<w:document><w:body><w:p><w:r><w:t>Lab 3</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Due Friday &amp; </w:t></w:r><w:r><w:t>graded</w:t></w:r></w:p></w:body></w:document>'),
		"word/media/big.bin": new Uint8Array(100),
	});
	const d = await extractText("lab.docx", "", docx);
	assert.deepEqual(d, { ok: true, text: "Lab 3\nDue Friday & graded", via: "docx" });

	const pptx = zipSync({
		"ppt/slides/slide10.xml": strToU8("<p:sld><a:p><a:r><a:t>Ten</a:t></a:r></a:p></p:sld>"),
		"ppt/slides/slide2.xml": strToU8("<p:sld><a:p><a:r><a:t>Two</a:t></a:r></a:p></p:sld>"),
	});
	const p = await extractText("deck.pptx", "", pptx);
	assert.equal(p.ok && p.text, "Slide 2\nTwo\n\nSlide 10\nTen");
});

test("a broken Office file comes back as not readable, not a crash", async () => {
	const r = await extractText("bad.docx", "", new Uint8Array([1, 2, 3]));
	assert.equal(r.ok, false);
});

test("PDF goes to the converter as text with images off, and says so when the converter is missing", async () => {
	const none = await extractText("syllabus.pdf", "application/pdf", new Uint8Array([37, 80, 68, 70]));
	assert.equal(none.ok, false);
	assert.match(!none.ok ? none.reason : "", /Workers AI binding/);

	let seen: any;
	const converter = {
		async toMarkdown(file: { name: string; blob: Blob }, options?: unknown) {
			seen = { name: file.name, size: file.blob.size, options };
			return { format: "text", data: "Week 1: intro" };
		},
	};
	const ok = await extractText("syllabus.pdf", "application/pdf", new Uint8Array([37, 80, 68, 70]), converter);
	assert.deepEqual(ok, { ok: true, text: "Week 1: intro", via: "markdown-conversion" });
	assert.equal(seen.size, 4);
	assert.deepEqual(seen.options.conversionOptions.pdf.images, { convert: false });
	assert.equal(seen.options.conversionOptions.output.format, "text");

	const failing = { toMarkdown: async () => ({ format: "error", error: "bad pdf" }) };
	assert.equal((await extractText("x.pdf", "", new Uint8Array(4), failing)).ok, false);
});

test("an unreadable file kind returns its details with a note", async () => {
	const { client } = fake({
		...fileRoutes(`${BASE}/files/30/download`, 3, "image/png", "photo.png"),
		"/files/30/download": () => ({ raw: "png", headers: { "Content-Type": "image/png" } }),
	});
	const r = await readFile(client, "7", "30");
	assert.equal(r[0].name, "photo.png");
	assert.match(String(r[0].note), /can't be read as text/);
});
