// A tiny stand-in for Canvas, for the end-to-end test. Records every method it sees.
import http from "node:http";
const port = Number(process.argv[2] ?? 9911);
const methods = [];
const paths = [];
const data = {
	"/api/v1/courses": [{ id: 7, name: "BIO 101", course_code: "BIO101", term: { name: "Fall 2026" }, enrollments: [{ type: "student", computed_current_score: 91, computed_current_grade: "A-" }] }],
	"/api/v1/planner/items": [{ plannable_type: "assignment", context_name: "BIO 101", course_id: 7, plannable_date: "2026-12-15T04:59:00Z", plannable: { title: "Final demo", points_possible: 100 }, submissions: { submitted: false, missing: false }, html_url: "/courses/7/assignments/1" }],
	"/api/v1/users/self/missing_submissions": [],
	// Course 7: student only. Course 8: TA and student (mixed), so content is refused.
	"/api/v1/courses/7": { id: 7, name: "BIO 101", syllabus_body: "<h2>Grading</h2><p>Demo 40%</p>", enrollments: [{ type: "student", role: "StudentEnrollment", enrollment_state: "active" }] },
	"/api/v1/courses/8": { id: 8, name: "CHEM 210", syllabus_body: "<p>secret grader notes</p>", enrollments: [{ type: "ta", role: "Grader", enrollment_state: "active" }, { type: "student", role: "StudentEnrollment", enrollment_state: "active" }] },
	"/api/v1/courses/7/modules": [{ id: 1, name: "Week 1", position: 1, items: [{ id: 11, title: "Week 1 notes", type: "Page", page_url: "week-1-notes", html_url: "/courses/7/modules/items/11" }, { id: 12, title: "Rubric", type: "File", content_id: 30 }] }],
	"/api/v1/courses/7/pages": [{ url: "week-1-notes", title: "Week 1 notes", updated_at: "2026-12-01T00:00:00Z" }],
	"/api/v1/courses/7/pages/week-1-notes": { url: "week-1-notes", title: "Week 1 notes", body: "<p>Bring your laptop.</p>" },
	"/api/v1/courses/7/files": [{ id: 30, display_name: "rubric.txt", "content-type": "text/plain", size: 18 }],
	"/api/v1/courses/7/files/30": { id: 30, display_name: "rubric.txt", "content-type": "text/plain", size: 18, url: `http://127.0.0.1:${port}/files/30/download?verifier=abc` },
	"/api/v1/courses/8/modules": [{ id: 2, name: "Grader key", items: [] }],
	"/api/v1/courses/7/tabs": [{ id: "home", label: "Home", type: "internal" }, { id: "grades", label: "Grades", type: "internal" }],
	"/api/v1/courses/7/sections": [{ id: 3, name: "002" }],
	"/api/v1/courses/7/assignments/1": { id: 1, name: "Final demo", description: '<p>Demo your app. <a href="/courses/7/files/30">Rubric</a></p>', points_possible: 100, rubric: [{ id: "c1", description: "Works", points: 60, ratings: [] }] },
	"/api/v1/courses/7/assignments/1/submissions/self": { attempt: 1, submitted_at: "2026-12-14T20:00:00Z", workflow_state: "submitted", submission_history: [{ attempt: 1, submitted_at: "2026-12-14T20:00:00Z", attachments: [{ id: 40, display_name: "report.txt", "content-type": "text/plain", size: 14, url: `http://127.0.0.1:${port}/users/9/files/40/download?verifier=xyz` }] }] },
	"/api/v1/courses/7/enrollments": [{ type: "StudentEnrollment", grades: { current_score: 91, current_grade: "A-" } }],
	"/api/v1/courses/7/assignment_groups": [{ id: 1, name: "Projects", group_weight: 100, assignments: [{ id: 1, name: "Final demo", points_possible: 100 }] }],
	"/api/v1/courses/7/discussion_topics": [{ id: 9, title: "Team intros", discussion_subentry_count: 1 }],
	"/api/v1/courses/7/discussion_topics/9": { id: 9, title: "Team intros", message: "<p>Say hi</p>" },
	"/api/v1/courses/7/discussion_topics/9/view": { participants: [{ id: 1, display_name: "Ada" }], view: [{ id: 100, user_id: 1, message: "<p>Hi team</p>" }] },
	"/api/v1/courses/7/quizzes": [{ id: 4, title: "Quiz 1", time_limit: 20 }],
	"/api/v1/courses/7/modules/1/items/11": { id: 11, title: "Week 1 notes", type: "Page", page_url: "week-1-notes" },
	"/api/v1/courses/7/users": [{ id: 1, name: "Ada", enrollments: [{ course_id: 7, type: "StudentEnrollment", course_section_id: 3 }] }],
	"/api/v1/users/self/groups": [{ id: 50, name: "Team 4", course_id: 7 }],
	"/api/v1/groups/50/users": [{ name: "Ada" }],
	"/api/v1/calendar_events": [{ id: 2, title: "Demo day", start_at: "2026-12-15T15:00:00Z" }],
	"/api/v1/announcements": [{ id: 5, context_code: "course_7", title: "Demo schedule", posted_at: "2026-12-12T15:00:00Z", message: "<p>Demos are Monday.</p>" }],
};
http.createServer((req, res) => {
	const url = new URL(req.url, `http://localhost:${port}`);
	if (url.pathname === "/__methods") return res.end(JSON.stringify(methods));
	if (url.pathname === "/__paths") return res.end(JSON.stringify(paths));
	methods.push(req.method);
	paths.push(url.pathname);
	if (req.headers.authorization !== "Bearer test-canvas-token") { res.statusCode = 401; return res.end("{}"); }
	if (url.pathname === "/files/30/download") { res.setHeader("Content-Type", "text/plain"); return res.end("Demo: 40 points.\n"); }
	if (url.pathname === "/users/9/files/40/download") { res.setHeader("Content-Type", "text/plain"); return res.end("My demo report"); }
	const body = data[url.pathname];
	if (!body) { res.statusCode = 404; return res.end("{}"); }
	res.setHeader("Content-Type", "application/json");
	res.end(JSON.stringify(body));
}).listen(port, "127.0.0.1");
