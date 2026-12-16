// Runs the whole OAuth + MCP flow against `wrangler dev`, the way Claude would.
import assert from "node:assert/strict";
import crypto from "node:crypto";
const BASE = process.argv[2] ?? "http://localhost:8787";
const CANVAS = process.argv[3] ?? "http://127.0.0.1:9911";
const ACCESS = process.argv[4] ?? "http://127.0.0.1:9922";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const step = (m) => console.log("✓", m);
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const cookieOf = (res) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

// Discovery and the 401 challenge
const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
assert.equal(prm.resource, `${BASE}/mcp`);
const unauth = await fetch(`${BASE}/mcp`, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
assert.equal(unauth.status, 401);
assert.match(unauth.headers.get("WWW-Authenticate") ?? "", /resource_metadata/);
step("MCP endpoint refuses requests without a token and points to OAuth discovery");
const asMeta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();

// Registration: only Claude's callback is accepted
const bad = await fetch(asMeta.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], client_name: "Evil", token_endpoint_auth_method: "none" }) });
assert.equal(bad.status, 400);
step("registration with a non-Claude redirect is refused");
const reg = await (await fetch(asMeta.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Claude", token_endpoint_auth_method: "none" }) })).json();
assert.ok(reg.client_id);
step("Claude-style client registered");

async function startAuthorize() {
	const verifier = b64url(crypto.randomBytes(32));
	const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
	const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st8", scope: "canvas:read", resource: `${BASE}/mcp` });
	const res = await fetch(`${asMeta.authorization_endpoint}?${q}`);
	assert.equal(res.status, 200, await res.clone().text());
	const html = await res.text();
	const handle = html.match(/name="handle" value="([^"]+)"/)[1];
	assert.match(html, /claude\.ai/);
	assert.equal(res.headers.get("x-frame-options"), "DENY");
	return { verifier, handle, cookie: cookieOf(res) };
}
const post = (a, fields) => fetch(asMeta.authorization_endpoint, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: a.cookie }, body: new URLSearchParams({ handle: a.handle, ...fields }) });

// Deny
const d = await startAuthorize();
const denied = await post(d, { decision: "deny" });
assert.equal(denied.status, 302);
assert.match(denied.headers.get("location"), /error=access_denied/);
step("Deny sends access_denied back to Claude");

// Approve: the consent page sends the person to Cloudflare Access, then back to /callback.
async function signIn(email, mode = "good") {
	await fetch(`${ACCESS}/__login?email=${encodeURIComponent(email)}&mode=${mode}`);
	const a = await startAuthorize();
	const approved = await post(a, { decision: "approve" });
	assert.equal(approved.status, 302, await approved.clone().text());
	const toAccess = new URL(approved.headers.get("location"));
	assert.equal(toAccess.origin, ACCESS);
	assert.match(toAccess.pathname, /\/cdn-cgi\/access\/sso\/oidc\/[^/]+\/authorization$/);
	assert.equal(toAccess.searchParams.get("code_challenge_method"), "S256");
	assert.ok(toAccess.searchParams.get("nonce"));
	assert.equal(toAccess.searchParams.get("client_secret"), null);
	const back = await fetch(toAccess, { redirect: "manual" });
	assert.equal(back.status, 302);
	const callback = new URL(back.headers.get("location"));
	assert.equal(callback.origin + callback.pathname, `${BASE}/callback`);
	const cookie = [a.cookie, cookieOf(approved)].filter(Boolean).join("; ");
	const done = await fetch(callback, { redirect: "manual", headers: { Cookie: cookie } });
	return { a, done, callback, cookie };
}

// The same Access code cannot be replayed without the sign-in cookie.
const first = await signIn("owner@example.edu");
const replay = await fetch(first.callback, { redirect: "manual" });
assert.notEqual(replay.status, 302);
step("callback without the sign-in cookie is refused");

for (const [who, mode, why] of [
	["stranger@example.com", "good", "an email that is not on ALLOWED_EMAILS"],
	["owner@example.edu", "stranger-key", "an ID token signed by another key"],
	["owner@example.edu", "wrong-issuer", "an ID token from another issuer"],
	["owner@example.edu", "wrong-nonce", "an ID token with the wrong nonce"],
]) {
	const { done } = await signIn(who, mode);
	assert.equal(done.status, 302, await done.clone().text());
	const back = new URL(done.headers.get("location"));
	assert.equal(back.origin + back.pathname, REDIRECT);
	assert.equal(back.searchParams.get("error"), "access_denied");
	assert.equal(back.searchParams.get("code"), null);
	step(`sign-in refused for ${why}`);
}

const { a, done: ok } = await signIn("Owner@Example.edu");
assert.equal(ok.status, 302, await ok.text());
const loc = new URL(ok.headers.get("location"));
assert.equal(loc.origin + loc.pathname, REDIRECT);
assert.equal(loc.searchParams.get("state"), "st8");
const code = loc.searchParams.get("code");
assert.ok(code);
step("Cloudflare Access sign-in for the allowed email returns a code to Claude's callback");

const tok = await (await fetch(asMeta.token_endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: a.verifier, resource: `${BASE}/mcp` }) })).json();
assert.ok(tok.access_token, JSON.stringify(tok));
assert.ok(tok.refresh_token);
step("code exchanged for access and refresh tokens");

// MCP calls
let id = 0;
async function rpc(method, params = {}) {
	const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
	const text = await res.text();
	assert.equal(res.status, 200, text);
	const json = text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:")).slice(5));
	assert.ok(!json.error, JSON.stringify(json.error));
	return json.result;
}
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
const tools = (await rpc("tools/list")).tools;
assert.deepEqual(tools.map((t) => t.name).sort(), [
	"get_assignment", "get_course_overview", "get_course_page", "get_discussion", "get_grades", "get_outcomes", "get_quiz",
	"get_raw_file", "get_submissions", "get_syllabus", "list_announcements", "list_assignments", "list_calendar_events", "list_course_files",
	"list_course_groups", "list_course_modules", "list_course_pages", "list_courses", "list_discussions", "list_due_soon",
	"list_missing_submissions", "list_people", "list_quizzes", "read_attachment", "read_course_file", "read_module_item",
]);
assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
step(`tools listed: ${tools.map((t) => t.name).join(", ")}`);
const call = async (name, args = {}) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text);
const courses = await call("list_courses");
assert.equal(courses.items[0].current_grade, "A-");
const due = await call("list_due_soon", { days: 7 });
assert.equal(due.items[0].title, "Final demo");
const ann = await call("list_announcements", {});
assert.equal(ann.items[0].message, "Demos are Monday.");
const bad404 = await rpc("tools/call", { name: "get_submissions", arguments: { course_id: "999" } });
assert.equal(bad404.isError, true);
const badId = await rpc("tools/call", { name: "get_submissions", arguments: { course_id: "7/../../x" } }).catch((e) => ({ isError: true }));
assert.equal(badId.isError, true);
step("tools return Canvas data; bad ids and Canvas errors come back as tool errors");

// Course content: student-only course 7 works
const mods = await call("list_course_modules", { course_id: "7" });
assert.equal(mods.items[0].items[0].page_url, "week-1-notes");
const pages = await call("list_course_pages", { course_id: "7" });
assert.equal(pages.items[0].page_url, "week-1-notes");
const page = await call("get_course_page", { course_id: "7", page_url: "week-1-notes" });
assert.equal(page.items[0].text, "Bring your laptop.");
const syl = await call("get_syllabus", { course_id: "7" });
assert.match(syl.items[0].text, /Demo 40%/);
const files = await call("list_course_files", { course_id: "7" });
assert.equal(files.items[0].id, 30);
const file = await call("read_course_file", { course_id: "7", file_id: "30" });
assert.equal(file.items[0].text, "Demo: 40 points.\n");
const raw = await rpc("tools/call", { name: "get_raw_file", arguments: { course_id: "7", file_id: "30" } });
assert.equal(raw.content[1].type, "resource");
assert.equal(Buffer.from(raw.content[1].resource.blob, "base64").toString(), "Demo: 40 points.\n");
assert.equal(JSON.parse(raw.content[0].text).bytes, 17);
const rawSubmitted = await rpc("tools/call", { name: "get_raw_file", arguments: { course_id: "7", source: "submission", item_id: "1", file_id: "40" } });
assert.equal(rawSubmitted.content[1].type, "resource");
step("student-only course: modules, pages, a page, the syllabus, files, a file's text and a file sent as-is all read");

const overview = await call("get_course_overview", { course_id: "7" });
assert.equal(overview.items[0].navigation[1].read_with, "get_grades");
const assignment = await call("get_assignment", { course_id: "7", assignment_id: "1" });
assert.match(assignment.items[0].text, /Demo your app/);
assert.equal(assignment.items[0].links.files[0].file_id, 30);
assert.equal(assignment.items[0].your_submission.attempts[0].files[0].id, 40);
const report = await call("read_attachment", { course_id: "7", source: "submission", item_id: "1", attachment_id: "40" });
assert.equal(report.items[0].text, "My demo report");
const grades = await call("get_grades", { course_id: "7" });
assert.equal(grades.items[0].total.current_grade, "A-");
const discussions = await call("list_discussions", { course_id: "7" });
assert.equal(discussions.items[0].id, 9);
const discussion = await call("get_discussion", { course_id: "7", topic_id: "9" });
assert.match(discussion.items[0].text, /Ada[\s\S]*Hi team/);
assert.equal((await call("list_quizzes", { course_id: "7" })).items[0].title, "Quiz 1");
assert.equal((await call("read_module_item", { course_id: "7", module_id: "1", item_id: "11" })).items[0].text, "Bring your laptop.");
assert.equal((await call("list_people", { course_id: "7" })).items[0].sections[0], "002");
assert.deepEqual((await call("list_course_groups", { course_id: "7" })).items[0].members, ["Ada"]);
assert.ok((await call("list_calendar_events", { course_id: "7" })).items.length >= 1);
step("student-only course: overview, an assignment with your submitted file, grades, discussions, quizzes, module items, people, groups and calendar all read");

// Course 8 has a grader role too: every content tool refuses, the old tools still work
const contentTools = [
	["list_course_modules", {}], ["list_course_pages", {}], ["get_course_page", { page_url: "front_page" }],
	["get_syllabus", {}], ["list_course_files", {}], ["read_course_file", { file_id: "30" }],
	["get_course_overview", {}], ["get_assignment", { assignment_id: "1" }],
	["read_attachment", { source: "submission", item_id: "1", attachment_id: "40" }], ["get_grades", {}],
	["get_raw_file", { file_id: "30" }], ["get_raw_file", { source: "submission", item_id: "1", file_id: "40" }],
	["list_discussions", {}], ["get_discussion", { topic_id: "9" }], ["list_quizzes", {}], ["get_quiz", { quiz_id: "4" }],
	["read_module_item", { module_id: "1", item_id: "11" }], ["list_calendar_events", {}], ["list_people", {}],
	["list_course_groups", {}], ["get_outcomes", {}],
];
for (const [name, args] of contentTools) {
	const r = await rpc("tools/call", { name, arguments: { course_id: "8", ...args } });
	assert.equal(r.isError, true, name);
	assert.match(r.content[0].text, /only role is student/);
	assert.doesNotMatch(r.content[0].text, /secret grader notes/);
}
const refused = await (await fetch(`${CANVAS}/__paths`)).json();
assert.ok(!refused.some((p) => p.startsWith("/api/v1/courses/8/")), JSON.stringify(refused));
step(`course where you're also a grader: all ${contentTools.length} content tools refuse before asking Canvas for any content`);

const methods = await (await fetch(`${CANVAS}/__methods`)).json();
assert.ok(methods.length > 0 && methods.every((m) => m === "GET"), JSON.stringify(methods));
step(`fake Canvas saw ${methods.length} requests, all GET`);

const forged = await fetch(`${BASE}/mcp`, { method: "POST", headers: { Authorization: "Bearer made-up:token:value", "Content-Type": "application/json" }, body: "{}" });
assert.equal(forged.status, 401);
step("a made-up token is refused");
console.log("ALL E2E CHECKS PASSED");
