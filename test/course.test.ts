import { test } from "node:test";
import assert from "node:assert/strict";
import { CanvasClient, CanvasError } from "../src/canvas.ts";
import { getDiscussion, getQuiz, listDiscussions, listQuizzes, readModuleItem } from "../src/activities.ts";
import { courseOverview, getAssignment, getGrades, getOutcomes, listCalendar, listGroups, listPeople, readAttachment } from "../src/course.ts";
import { extractLinks } from "../src/links.ts";
import { listCourses } from "../src/queries.ts";
import { checkEnrollments } from "../src/roles.ts";

type Call = { url: string; init: RequestInit };
type Reply = { body?: unknown; raw?: BodyInit; status?: number; headers?: Record<string, string> };

const BASE = "https://canvas.example.edu";
const STUDENT = [{ type: "student", role: "StudentEnrollment", enrollment_state: "active" }];

function fake(routes: Record<string, (url: URL) => Reply>) {
	const calls: Call[] = [];
	const fetch = async (input: string, init: RequestInit) => {
		calls.push({ url: input, init });
		const url = new URL(input);
		const route = routes[`${url.origin}${url.pathname}`] ?? (url.origin === BASE ? routes[url.pathname] : undefined);
		if (!route) return new Response(JSON.stringify({ errors: [{ message: "not found" }] }), { status: 404 });
		const r = route(url);
		const raw = r.raw ?? JSON.stringify(r.body);
		return new Response(r.status && r.status >= 300 && r.status < 400 ? null : raw, {
			status: r.status ?? 200,
			headers: { "Content-Type": "application/json", ...r.headers },
		});
	};
	return { client: new CanvasClient({ baseUrl: BASE, token: "secret-token", fetch }), calls };
}

const course = (id: number, enrollments: unknown, extra: Record<string, unknown> = {}) => ({
	[`/api/v1/courses/${id}`]: () => ({ body: { id, name: `Course ${id}`, enrollments, ...extra } }),
});

// ---- the gate ----

test("role gate: a finished course where you were only a student stays readable", () => {
	const past = checkEnrollments([{ type: "student", role: "StudentEnrollment", enrollment_state: "completed" }]);
	assert.equal(past.allowed, true);
	assert.equal(past.past, true);
	// An active TA role wins over an old student enrollment.
	assert.equal(checkEnrollments([{ type: "student", enrollment_state: "completed" }, { type: "ta", role: "Grader", enrollment_state: "active" }]).allowed, false);
	// A finished course where you were also a TA is still refused.
	assert.equal(checkEnrollments([{ type: "student", enrollment_state: "completed" }, { type: "ta", enrollment_state: "completed" }]).allowed, false);
	assert.equal(checkEnrollments([{ type: "student", enrollment_state: "invited" }]).allowed, false);
});

test("every new course tool refuses a mixed-role course before reading any content", async () => {
	const mixed = [...STUDENT, { type: "ta", role: "Grader", enrollment_state: "active" }];
	const { client, calls } = fake(course(8, mixed));
	const attempts = [
		() => courseOverview(client, "8"),
		() => getAssignment(client, "8", "1"),
		() => readAttachment(client, "8", "submission", "1", "2"),
		() => readAttachment(client, "8", "discussion", "1", "2"),
		() => getGrades(client, "8"),
		() => listPeople(client, "8"),
		() => listGroups(client, "8"),
		() => listCalendar(client, "8", 30, 30),
		() => getOutcomes(client, "8"),
		() => listDiscussions(client, "8"),
		() => getDiscussion(client, "8", "1"),
		() => listQuizzes(client, "8"),
		() => getQuiz(client, "8", "1"),
		() => readModuleItem(client, "8", "1", "2"),
	];
	for (const attempt of attempts) await assert.rejects(attempt(), /only role is student/);
	assert.equal(calls.length, attempts.length);
	assert.ok(calls.every((c) => new URL(c.url).pathname === "/api/v1/courses/8" && c.init.method === "GET"));
});

// ---- links ----

test("links inside instructor HTML are found, on the Canvas site and off it", () => {
	const html = `
		<p><a href="/courses/7/files/30?wrap=1" data-api-endpoint="${BASE}/api/v1/courses/7/files/30">Lecture 3 slides</a></p>
		<img src="/courses/7/files/31/preview">
		<a href="${BASE}/courses/7/pages/week-2">Week 2</a>
		<a href="/courses/7/assignments/5">HW</a> <a href="/courses/7/discussion_topics/9">Intro</a> <a href='/courses/7/quizzes/4'>Q</a>
		<a href="https://zoom.example/j/1?pwd=x&amp;a=b">Zoom</a>
		<a href="javascript:alert(1)">bad</a>`;
	const links = extractLinks(html, new URL(BASE))!;
	assert.deepEqual(links.files, [
		{ course_id: 7, file_id: 30, text: "Lecture 3 slides" },
		{ course_id: 7, file_id: 31, text: null },
	]);
	assert.deepEqual(links.pages, [{ course_id: 7, page_url: "week-2" }]);
	assert.deepEqual(links.assignments, [{ course_id: 7, assignment_id: 5 }]);
	assert.deepEqual(links.discussions, [{ course_id: 7, topic_id: 9 }]);
	assert.deepEqual(links.quizzes, [{ course_id: 7, quiz_id: 4 }]);
	assert.deepEqual(links.external, ["https://zoom.example/j/1?pwd=x&a=b"]);
	assert.equal(extractLinks("<p>no links</p>", new URL(BASE)), undefined);
});

// ---- courses ----

test("list_courses can list past courses and says where content can be read", async () => {
	let seen: URL | undefined;
	const { client } = fake({
		"/api/v1/courses": (url) => {
			seen = url;
			return {
				body: [
					{ id: 1, name: "A", enrollments: [{ type: "student", enrollment_state: "completed" }] },
					{ id: 2, name: "B", enrollments: [{ type: "student" }, { type: "ta", role: "Grader" }] },
				],
			};
		},
	});
	const courses = await listCourses(client, "completed");
	assert.equal(seen!.searchParams.get("enrollment_state"), "completed");
	assert.deepEqual(courses.map((c) => c.content_readable), [true, false]);
	await listCourses(client, "all");
	assert.deepEqual(seen!.searchParams.getAll("state[]"), ["available", "completed"]);
	assert.equal(seen!.searchParams.get("enrollment_state"), null);
});

test("course overview lists the navigation sections with the tool for each", async () => {
	const { client } = fake({
		...course(7, STUDENT, { term: { name: "Fall 2026" }, public_description: "<p>Intro to things</p>", sections: [{ name: "Section 002" }] }),
		"/api/v1/courses/7/tabs": () => ({
			body: [
				{ id: "home", label: "Home", type: "internal", html_url: "/courses/7" },
				{ id: "grades", label: "Grades", type: "internal" },
				{ id: "context_external_tool_5", label: "Gradescope", type: "external" },
				{ id: "files", label: "Files", hidden: true },
			],
		}),
		"/api/v1/courses/7/sections": () => ({ body: [{ id: 1, name: "Section 002" }] }),
	});
	const [o] = (await courseOverview(client, "7")) as any[];
	assert.equal(o.term, "Fall 2026");
	assert.equal(o.description, "Intro to things");
	assert.deepEqual(o.your_sections, ["Section 002"]);
	assert.deepEqual(o.navigation.map((t: any) => t.label), ["Home", "Grades", "Gradescope"]);
	assert.equal(o.navigation[1].read_with, "get_grades");
	assert.match(o.navigation[2].read_with, /outside tool/);
});

// ---- assignments and submission files ----

const ASSIGNMENT = {
	id: 5,
	name: "Lab 3",
	description: '<p>Build a parser.</p><p><a href="/courses/7/files/30">starter.zip</a></p>',
	due_at: "2026-12-10T04:59:00Z",
	points_possible: 20,
	submission_types: ["online_upload"],
	allowed_extensions: ["pdf"],
	score_statistics: { mean: 15, max: 20, min: 4 },
	rubric: [
		{ id: "c1", description: "Correctness", points: 15, ratings: [{ id: "r1", description: "Full", points: 15 }, { id: "r2", description: "Partial", points: 8 }] },
		{ id: "c2", description: "Style", points: 5, ratings: [] },
	],
	html_url: "/courses/7/assignments/5",
};
const SUBMISSION = {
	attempt: 2,
	submitted_at: "2026-12-09T20:00:00Z",
	workflow_state: "graded",
	score: 13,
	grade: "13",
	rubric_assessment: { c1: { points: 8, rating_id: "r2", comments: "Missing edge cases" } },
	submission_history: [
		{ attempt: 1, submitted_at: "2026-12-08T20:00:00Z", submission_type: "online_upload", attachments: [{ id: 90, display_name: "lab3-v1.pdf", "content-type": "application/pdf", size: 900, url: `${BASE}/files/90/download?verifier=v` }] },
		{ attempt: 2, submitted_at: "2026-12-09T20:00:00Z", submission_type: "online_upload", attachments: [{ id: 91, display_name: "lab3.txt", "content-type": "text/plain", size: 12, url: `${BASE}/files/91/download?download_frd=1&verifier=v` }] },
	],
	submission_comments: [
		{ author_name: "Prof", created_at: "2026-12-11T00:00:00Z", comment: "See notes", attachments: [{ id: 92, display_name: "notes.txt", size: 5, url: `${BASE}/users/44/files/92/download?verifier=w` }] },
	],
};

test("get_assignment reads instructions, rubric marks, every attempt and comments", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/assignments/5": () => ({ body: ASSIGNMENT }),
		"/api/v1/courses/7/assignments/5/submissions/self": (url) => {
			assert.deepEqual(url.searchParams.getAll("include[]"), ["submission_history", "submission_comments", "rubric_assessment"]);
			return { body: SUBMISSION };
		},
	});
	const [a] = (await getAssignment(client, "7", "5")) as any[];
	assert.match(a.text, /Build a parser\./);
	assert.deepEqual(a.links.files, [{ course_id: 7, file_id: 30, text: "starter.zip" }]);
	assert.equal(a.rubric[0].your_points, 8);
	assert.equal(a.rubric[0].your_rating, "Partial");
	assert.equal(a.rubric[0].grader_comment, "Missing edge cases");
	assert.equal(a.rubric[1].your_points, undefined);
	assert.deepEqual(a.class_score_statistics, { mean: 15, max: 20, min: 4 });
	assert.equal(a.your_submission.status, "graded");
	assert.deepEqual(a.your_submission.attempts.map((h: any) => h.files[0].id), [90, 91]);
	assert.equal(a.your_submission.comments[0].files[0].name, "notes.txt");
});

test("get_assignment still answers when Canvas hides your submission", async () => {
	const { client } = fake({ ...course(7, STUDENT), "/api/v1/courses/7/assignments/5": () => ({ body: ASSIGNMENT }) });
	const [a] = (await getAssignment(client, "7", "5")) as any[];
	assert.equal(a.your_submission, null);
	assert.match(a.your_submission_note, /404/);
});

test("read_attachment reads a submitted file and a comment file, with the token only on Canvas", async () => {
	const { client, calls } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/assignments/5/submissions/self": () => ({ body: SUBMISSION }),
		"/files/91/download": () => ({ status: 302, headers: { Location: "https://x.inscloudgate.net/f/91?sig=1" } }),
		"https://x.inscloudgate.net/f/91": () => ({ raw: "my lab text", headers: { "Content-Type": "text/plain" } }),
		"/users/44/files/92/download": () => ({ raw: "notes", headers: { "Content-Type": "text/plain" } }),
	});
	assert.equal(((await readAttachment(client, "7", "submission", "5", "91")) as any[])[0].text, "my lab text");
	assert.equal(((await readAttachment(client, "7", "submission", "5", "92")) as any[])[0].text, "notes");
	for (const c of calls) {
		assert.equal(c.init.method, "GET");
		const auth = (c.init.headers as Record<string, string>).Authorization;
		if (new URL(c.url).origin !== BASE) assert.equal(auth, undefined);
	}
});

test("read_attachment refuses a file Canvas does not list on that item, and odd download addresses", async () => {
	const { client, calls } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/assignments/5/submissions/self": () => ({
			body: { ...SUBMISSION, submission_comments: [{ attachments: [{ id: 93, display_name: "x.txt", url: "https://evil.example/files/93/download" }, { id: 94, display_name: "y.txt", url: `${BASE}/api/v1/users/self` }] }] },
		}),
	});
	await assert.rejects(readAttachment(client, "7", "submission", "5", "12345"), /does not list a file 12345/);
	await assert.rejects(readAttachment(client, "7", "submission", "5", "93"), /outside its own download path/);
	await assert.rejects(readAttachment(client, "7", "submission", "5", "94"), /outside its own download path/);
	assert.ok(calls.every((c) => c.url.startsWith(BASE) && !c.url.includes("download")));
});

// ---- grades, people, groups, calendar, outcomes ----

test("get_grades shows the total, group weights and each score", async () => {
	const { client } = fake({
		...course(7, STUDENT, { apply_assignment_group_weights: true }),
		"/api/v1/courses/7/enrollments": () => ({ body: [{ type: "StudentEnrollment", grades: { current_score: 88.5, current_grade: "B+", final_score: 70 } }] }),
		"/api/v1/courses/7/assignment_groups": () => ({
			body: [{ id: 1, name: "Labs", group_weight: 40, rules: { drop_lowest: 1 }, assignments: [{ id: 5, name: "Lab 3", points_possible: 20, submission: { workflow_state: "graded", score: 13 } }] }],
		}),
	});
	const [g] = (await getGrades(client, "7")) as any[];
	assert.equal(g.total.current_grade, "B+");
	assert.equal(g.weighted_by_group, true);
	assert.equal(g.groups[0].weight_percent, 40);
	assert.equal(g.groups[0].drop_lowest, 1);
	assert.equal(g.groups[0].assignments[0].score, 13);
	assert.equal(g.groups[0].assignments[0].status, "graded");
});

test("people, groups, calendar and outcomes read for a student course", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/sections": () => ({ body: [{ id: 3, name: "002" }] }),
		"/api/v1/courses/7/users": (url) => ({
			body: [{ id: 1, name: url.searchParams.get("search_term") ?? "Ada", pronouns: "she/her", enrollments: [{ course_id: 7, type: "TeacherEnrollment", role: "TeacherEnrollment", course_section_id: 3 }] }],
		}),
		"/api/v1/users/self/groups": () => ({ body: [{ id: 50, name: "Team 4", course_id: 7 }, { id: 51, name: "Other course", course_id: 9 }] }),
		"/api/v1/groups/50/users": () => ({ body: [{ name: "Ada" }, { name: "Bo" }] }),
		"/api/v1/calendar_events": (url) => ({
			body:
				url.searchParams.get("type") === "event"
					? [{ id: 2, title: "Midterm", start_at: "2026-12-20T15:00:00Z", location_name: "Room 101", description: "<p>Bring ID</p>" }]
					: [{ id: "assignment_5", title: "Lab 3", assignment: { id: 5, due_at: "2026-12-10T04:59:00Z" } }],
		}),
		"/api/v1/courses/7/outcome_group_links": () => ({ body: [{ outcome: { id: 8, title: "Parsing", mastery_points: 3 } }] }),
		"/api/v1/courses/7/outcome_rollups": () => ({ body: { rollups: [{ scores: [{ score: 4, links: { outcome: "8" } }] }] } }),
	});
	const people = (await listPeople(client, "7", "teacher", "Ada")) as any[];
	assert.deepEqual(people[0], { id: 1, name: "Ada", pronouns: "she/her", roles: ["Teacher"], sections: ["002"] });
	const groups = (await listGroups(client, "7")) as any[];
	assert.deepEqual(groups.map((g) => [g.name, g.members]), [["Team 4", ["Ada", "Bo"]]]);
	const cal = (await listCalendar(client, "7", 30, 30)) as any[];
	assert.deepEqual(cal.map((e) => [e.kind, e.title]), [["due date", "Lab 3"], ["event", "Midterm"]]);
	assert.equal(cal[1].details, "Bring ID");
	const outcomes = (await getOutcomes(client, "7")) as any[];
	assert.equal(outcomes[0].your_score, 4);
});

test("outcomes the course keeps from students come back as one clear error", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/outcome_group_links": () => ({ status: 403, body: { errors: [{ message: "unauthorized" }] } }),
		"/api/v1/courses/7/outcome_rollups": () => ({ status: 401, body: {} }),
	});
	await assert.rejects(getOutcomes(client, "7"), /does not show this course's outcomes/);
});

// ---- discussions ----

test("get_discussion reads the post and threaded replies, and their files can be read", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/discussion_topics": (url) => ({ body: [{ id: 9, title: url.searchParams.get("only_announcements") ? "Exam moved" : "Intro", message: "<p>Say hi</p>", discussion_subentry_count: 2 }] }),
		"/api/v1/courses/7/discussion_topics/9": () => ({ body: { id: 9, title: "Intro", message: '<p>Say hi. <a href="/courses/7/files/30">Guide</a></p>', author: { display_name: "Prof" }, attachments: [] } }),
		"/api/v1/courses/7/discussion_topics/9/view": () => ({
			body: {
				participants: [{ id: 1, display_name: "Ada" }, { id: 2, display_name: "Bo" }],
				view: [
					{ id: 100, user_id: 1, created_at: "2026-12-01T00:00:00Z", message: "<p>Hi all</p>", attachment: { id: 77, display_name: "intro.txt", size: 3, url: `${BASE}/users/1/files/77/download` }, replies: [{ id: 101, user_id: 2, message: "<p>Hey Ada</p>" }] },
					{ id: 102, user_id: 2, deleted: true },
				],
			},
		}),
		"/users/1/files/77/download": () => ({ raw: "hey", headers: { "Content-Type": "text/plain" } }),
	});
	assert.equal(((await listDiscussions(client, "7", true)) as any[])[0].title, "Exam moved");
	const [d] = (await getDiscussion(client, "7", "9")) as any[];
	assert.equal(d.reply_count, 2);
	assert.match(d.text, /- Ada, 2026-12-01T00:00:00Z:\n  Hi all\n  \[files: intro\.txt \(id 77\)\]\n  - Bo, no date:\n    Hey Ada/);
	assert.deepEqual(d.links.files, [{ course_id: 7, file_id: 30, text: "Guide" }]);
	assert.equal(((await readAttachment(client, "7", "discussion", "9", "77")) as any[])[0].text, "hey");
});

test("a discussion that needs your first post says so instead of failing", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/discussion_topics/9": () => ({ body: { id: 9, title: "Debate", message: "<p>Post first</p>", require_initial_post: true } }),
		"/api/v1/courses/7/discussion_topics/9/view": () => ({ status: 403, body: { errors: [{ message: "You must post first" }] } }),
	});
	const [d] = (await getDiscussion(client, "7", "9")) as any[];
	assert.match(d.text, /Post first/);
	assert.match(d.replies_note, /after you post your own first reply/);
});

// ---- quizzes ----

test("get_quiz reads questions only from a finished attempt, never while one is open", async () => {
	let questionCalls = 0;
	const routes = (state: string) => ({
		...course(7, STUDENT),
		"/api/v1/courses/7/quizzes/4": () => ({ body: { id: 4, title: "Quiz 1", description: "<p>Ch. 2</p>", time_limit: 20 } }),
		"/api/v1/courses/7/quizzes/4/submissions": () => ({ body: { quiz_submissions: [{ id: 60, attempt: 1, workflow_state: state, score: 8, time_spent: 600 }] } }),
		"/api/v1/courses/7/quizzes/4/questions": (url: URL) => {
			questionCalls++;
			assert.equal(url.searchParams.get("quiz_submission_id"), "60");
			return { body: [{ question_name: "Q1", question_type: "multiple_choice_question", question_text: "<p>2+2?</p>", answers: [{ text: "4", weight: 100 }, { text: "5", weight: 0 }] }] };
		},
	});
	const open = fake(routes("untaken"));
	const [o] = (await getQuiz(open.client, "7", "4")) as any[];
	assert.equal(o.questions, null);
	assert.match(o.questions_note, /attempt open/);
	assert.equal(questionCalls, 0);

	const done = fake(routes("complete"));
	const [q] = (await getQuiz(done.client, "7", "4")) as any[];
	assert.equal(q.text, "Ch. 2");
	assert.equal(q.your_attempts[0].minutes_spent, 10);
	assert.deepEqual(q.questions[0].answers, [{ text: "4", correct: true, comment: null }, { text: "5", correct: false, comment: null }]);
});

test("get_quiz explains when Canvas keeps questions from students", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/quizzes/4": () => ({ body: { id: 4, title: "Quiz 1" } }),
		"/api/v1/courses/7/quizzes/4/submissions": () => ({ body: { quiz_submissions: [{ id: 60, attempt: 1, workflow_state: "complete" }] } }),
		"/api/v1/courses/7/quizzes/4/questions": () => ({ status: 401, body: {} }),
	});
	const [q] = (await getQuiz(client, "7", "4")) as any[];
	assert.equal(q.questions, null);
	assert.match(q.questions_note, /does not show this quiz's questions/);
});

test("list_quizzes says plainly when a course has no quizzes section", async () => {
	const { client, calls } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/quizzes": () => ({ status: 404, body: { errors: [{ message: "The specified resource does not exist." }] } }),
	});
	const rows = (await listQuizzes(client, "7")) as any[];
	assert.equal(rows.length, 1);
	assert.match(rows[0].note, /no Canvas quizzes/);
	assert.ok(calls.every((c) => (c.init.method ?? "GET") === "GET"));
});

test("list_quizzes still fails on other errors", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/quizzes": () => ({ status: 500, body: {} }),
	});
	await assert.rejects(listQuizzes(client, "7"), CanvasError);
});

// ---- module items ----

test("read_module_item opens pages, files and outside tools with the right reader", async () => {
	const { client } = fake({
		...course(7, STUDENT),
		"/api/v1/courses/7/modules/1/items/11": () => ({ body: { id: 11, title: "Notes", type: "Page", page_url: "week-1" } }),
		"/api/v1/courses/7/modules/1/items/12": () => ({ body: { id: 12, title: "Slides", type: "File", content_id: 30 } }),
		"/api/v1/courses/7/modules/1/items/13": () => ({ body: { id: 13, title: "Gradescope", type: "ExternalTool", html_url: "/courses/7/modules/items/13" } }),
		"/api/v1/courses/7/modules/1/items/14": () => ({ body: { id: 14, title: "Later", type: "Page", page_url: "x", content_details: { locked_for_user: true, lock_explanation: "Unlocks Monday" } } }),
		"/api/v1/courses/7/pages/week-1": () => ({ body: { url: "week-1", title: "Week 1", body: "<p>Read ch. 1</p>" } }),
		"/api/v1/courses/7/files/30": () => ({ body: { id: 30, display_name: "slides.txt", "content-type": "text/plain", size: 6, url: `${BASE}/files/30/download` } }),
		"/files/30/download": () => ({ raw: "slides", headers: { "Content-Type": "text/plain" } }),
	});
	assert.equal(((await readModuleItem(client, "7", "1", "11")) as any[])[0].text, "Read ch. 1");
	const file = ((await readModuleItem(client, "7", "1", "12")) as any[])[0];
	assert.equal(file.text, "slides");
	assert.equal(file.module_item.title, "Slides");
	assert.match(((await readModuleItem(client, "7", "1", "13")) as any[])[0].note, /outside tool/);
	const locked = ((await readModuleItem(client, "7", "1", "14")) as any[])[0];
	assert.equal(locked.locked, true);
	assert.equal(locked.note, "Unlocks Monday");
});

test("ids are checked before they reach a URL", async () => {
	const { client, calls } = fake(course(7, STUDENT));
	await assert.rejects(getAssignment(client, "7", "5/../x"), CanvasError);
	await assert.rejects(readAttachment(client, "7", "submission", "5", "../1"), CanvasError);
	assert.ok(calls.every((c) => new URL(c.url).pathname === "/api/v1/courses/7"));
});
