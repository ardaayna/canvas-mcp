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
	const body = data[url.pathname];
	if (!body) { res.statusCode = 404; return res.end("{}"); }
	res.setHeader("Content-Type", "application/json");
	res.end(JSON.stringify(body));
}).listen(port, "127.0.0.1");
