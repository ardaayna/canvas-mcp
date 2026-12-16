import { test } from "node:test";
import assert from "node:assert/strict";
import { CanvasClient, CanvasError, canvasId, nextLink, parseBaseUrl } from "../src/canvas.ts";
import { announcements, dueSoon, htmlToText, listAssignments, listCourses, missingSubmissions, submissions, submissionStatus } from "../src/queries.ts";

type Call = { url: string; init: RequestInit };

function fakeCanvas(routes: Record<string, (url: URL) => { body: unknown; link?: string; status?: number }>) {
	const calls: Call[] = [];
	const fetch = async (input: string, init: RequestInit) => {
		calls.push({ url: input, init });
		const url = new URL(input);
		const route = routes[url.pathname];
		if (!route) return new Response("nope", { status: 404 });
		const { body, link, status } = route(url);
		const headers = new Headers({ "Content-Type": "application/json" });
		if (link) headers.set("Link", link);
		return new Response(JSON.stringify(body), { status: status ?? 200, headers });
	};
	const client = new CanvasClient({ baseUrl: "https://canvas.example.edu", token: "secret-token", fetch });
	return { client, calls };
}

test("every request is a GET with the bearer token and no redirect following", async () => {
	const { client, calls } = fakeCanvas({ "/api/v1/courses": () => ({ body: [] }) });
	await listCourses(client);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].init.method, "GET");
	assert.equal(calls[0].init.redirect, "manual");
	assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer secret-token");
});

test("the client has no way to send anything but GET", () => {
	const proto = Object.getOwnPropertyNames(CanvasClient.prototype);
	assert.deepEqual(proto.sort(), ["assertSameSite", "buildUrl", "constructor", "download", "get", "list", "request"].sort());
});

test("base URL must be https and only an origin", () => {
	assert.throws(() => parseBaseUrl("http://canvas.example.edu"), CanvasError);
	assert.throws(() => parseBaseUrl("https://canvas.example.edu/api"), CanvasError);
	assert.throws(() => parseBaseUrl("https://user:pw@canvas.example.edu"), CanvasError);
	assert.equal(parseBaseUrl("https://canvas.example.edu/").origin, "https://canvas.example.edu");
	assert.equal(parseBaseUrl("http://localhost:9999", true).origin, "http://localhost:9999");
	assert.throws(() => parseBaseUrl("http://evil.example:9999", true), CanvasError);
});

test("ids are validated so paths cannot be steered", () => {
	assert.equal(canvasId("123"), "123");
	assert.throws(() => canvasId("1/../../users"), CanvasError);
	assert.throws(() => canvasId("self"), CanvasError);
	assert.equal(canvasId("self", true), "self");
	assert.throws(() => new CanvasClient({ baseUrl: "https://c.example.edu", token: "t" }).buildUrl("/api/v1/../x"), CanvasError);
});

test("missing token is reported", () => {
	assert.throws(() => new CanvasClient({ baseUrl: "https://c.example.edu", token: "" }), /CANVAS_TOKEN/);
});

test("pagination follows rel=next on the same site only", async () => {
	const { client, calls } = fakeCanvas({
		"/api/v1/courses": (url) =>
			url.searchParams.get("page") === "2"
				? { body: [{ id: 2, name: "B", course_code: "B", enrollments: [] }] }
				: {
						body: [{ id: 1, name: "A", course_code: "A", enrollments: [] }],
						link: '<https://canvas.example.edu/api/v1/courses?page=2&per_page=100>; rel="next", <https://canvas.example.edu/api/v1/courses?page=1>; rel="first"',
					},
	});
	const courses = await listCourses(client);
	assert.deepEqual(courses.map((c) => c.id), [1, 2]);
	assert.equal(calls.length, 2);

	const evil = fakeCanvas({
		"/api/v1/courses": () => ({ body: [], link: '<https://attacker.example/api/v1/courses?page=2>; rel="next"' }),
	});
	await assert.rejects(listCourses(evil.client), /outside the configured Canvas site/);
	assert.equal(evil.calls.length, 1, "token never sent to another host");
});

test("redirects and HTTP errors stop without echoing the body", async () => {
	const { client } = fakeCanvas({ "/api/v1/courses": () => ({ body: { secret: "x" }, status: 401 }) });
	await assert.rejects(listCourses(client), (e: CanvasError) => e.status === 401 && !e.message.includes("secret"));
	const redirect = fakeCanvas({ "/api/v1/courses": () => ({ body: {}, status: 302 }) });
	await assert.rejects(listCourses(redirect.client), /redirect/);
});

test("nextLink parses Canvas Link headers", () => {
	assert.equal(nextLink('<https://a/x?page=2>; rel="next"'), "https://a/x?page=2");
	assert.equal(nextLink('<https://a/x?page=1>; rel="current"'), undefined);
	assert.equal(nextLink(null), undefined);
});

test("courses include the current grade", async () => {
	const { client, calls } = fakeCanvas({
		"/api/v1/courses": () => ({
			body: [{ id: 7, name: "BIO 101", course_code: "BIO101", term: { name: "Fall 2026" }, enrollments: [{ type: "student", computed_current_score: 93.5, computed_current_grade: "A" }] }],
		}),
	});
	assert.deepEqual(await listCourses(client), [{ id: 7, name: "BIO 101", code: "BIO101", term: "Fall 2026", current_score: 93.5, current_grade: "A", content_readable: true }]);
	const url = new URL(calls[0].url);
	assert.equal(url.searchParams.get("enrollment_state"), "active");
	assert.deepEqual(url.searchParams.getAll("include[]"), ["total_scores", "term"]);
});

test("submission status wording", () => {
	assert.equal(submissionStatus(null), "no submission");
	assert.equal(submissionStatus({ excused: true }), "excused");
	assert.equal(submissionStatus({ workflow_state: "graded", score: 9 }), "graded");
	assert.equal(submissionStatus({ missing: true, workflow_state: "unsubmitted" }), "missing");
	assert.equal(submissionStatus({ submitted_at: "2026-12-01", late: true }), "submitted late");
	assert.equal(submissionStatus({ submitted_at: "2026-12-01" }), "submitted");
	assert.equal(submissionStatus({ workflow_state: "unsubmitted" }), "not submitted");
});

test("due soon uses the planner window and keeps links on the Canvas site", async () => {
	const now = new Date("2026-12-13T12:00:00Z");
	const { client, calls } = fakeCanvas({
		"/api/v1/planner/items": () => ({
			body: [
				{ plannable_type: "assignment", context_name: "BIO 101", course_id: 7, plannable_date: "2026-12-15T04:59:00Z", plannable: { title: "Final demo", points_possible: 100 }, submissions: { submitted: true, late: false, missing: false, graded: false }, html_url: "/courses/7/assignments/1" },
				{ plannable_type: "quiz", context_name: "HIST 150", plannable: { title: "Quiz" }, submissions: false, html_url: "https://attacker.example/x" },
			],
		}),
	});
	const items = await dueSoon(client, 7, now);
	assert.equal(items[0].status, "submitted");
	assert.equal(items[0].url, "https://canvas.example.edu/courses/7/assignments/1");
	assert.equal(items[1].status, null);
	assert.equal(items[1].url, null);
	const url = new URL(calls[0].url);
	assert.equal(url.searchParams.get("start_date"), "2026-12-13T12:00:00.000Z");
	assert.equal(url.searchParams.get("end_date"), "2026-12-20T12:00:00.000Z");
});

test("assignments for one course carry submission status", async () => {
	const { client, calls } = fakeCanvas({
		"/api/v1/courses/7": () => ({ body: { id: 7, name: "BIO 101" } }),
		"/api/v1/courses/7/assignments": () => ({
			body: [{ id: 1, name: "HW1", due_at: "2026-12-01T04:59:00Z", points_possible: 10, submission: { workflow_state: "graded", score: 9, grade: "9", submitted_at: "x" }, html_url: "https://canvas.example.edu/courses/7/assignments/1" }],
		}),
	});
	const list = await listAssignments(client, "7", "past");
	assert.equal(list[0].submission.status, "graded");
	assert.equal(list[0].course, "BIO 101");
	assert.equal(new URL(calls[1].url).searchParams.get("bucket"), "past");
});

test("missing submissions and single-submission details", async () => {
	const { client } = fakeCanvas({
		"/api/v1/users/self/missing_submissions": () => ({ body: [{ id: 3, course_id: 7, course: { name: "BIO 101" }, name: "Lab", due_at: "d" }] }),
		"/api/v1/courses/7/assignments/3/submissions/self": () => ({
			body: { assignment_id: 3, assignment: { name: "Lab", due_at: "d", points_possible: 5 }, workflow_state: "unsubmitted", missing: true, submission_comments: [{ author_name: "Prof", comment: "<p>See me</p>", created_at: "t" }] },
		}),
	});
	assert.equal((await missingSubmissions(client))[0].course, "BIO 101");
	const [one] = await submissions(client, "7", "3");
	assert.equal(one.status, "missing");
	assert.equal(one.comments[0].text, "See me");
});

test("announcements cover every active course and strip HTML", async () => {
	const now = new Date("2026-12-13T12:00:00Z");
	const { client, calls } = fakeCanvas({
		"/api/v1/courses": () => ({ body: [{ id: 7, name: "BIO 101", enrollments: [] }, { id: 8, name: "HIST 150", enrollments: [] }] }),
		"/api/v1/announcements": () => ({
			body: [
				{ id: 1, context_code: "course_7", title: "Old", posted_at: "2026-12-01T00:00:00Z", message: "<p>a</p>" },
				{ id: 2, context_code: "course_8", title: "New", posted_at: "2026-12-12T00:00:00Z", message: "<p>Demo moved&nbsp;to <b>Friday</b></p><script>x()</script>", author: { display_name: "Prof" } },
			],
		}),
	});
	const list = await announcements(client, undefined, 14, now);
	assert.equal(list[0].title, "New");
	assert.equal(list[0].course, "HIST 150");
	assert.equal(list[0].message, "Demo moved to Friday");
	assert.deepEqual(new URL(calls[1].url).searchParams.getAll("context_codes[]"), ["course_7", "course_8"]);
});

test("htmlToText truncates long text", () => {
	assert.equal(htmlToText("x".repeat(20), 5), "xxxxx…");
});
