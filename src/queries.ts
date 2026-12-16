/**
 * The questions this connector answers, each built only from GET requests
 * through CanvasClient. Results are trimmed to the fields that matter so the
 * answers stay small.
 */
import { CanvasClient, canvasId, type Query } from "./canvas.ts";
import { checkEnrollments } from "./roles.ts";

type Json = Record<string, any>;

const MAX_TEXT = 1500;

export function htmlToText(html: string | null | undefined, max = MAX_TEXT): string {
	if (!html) return "";
	const text = html
		.replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
		.replace(/<\s*br\s*\/?>/gi, "\n")
		.replace(/<\s*\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&#x27;/g, "'")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function submissionStatus(s: Json | null | undefined): string {
	if (!s) return "no submission";
	if (s.excused) return "excused";
	if (s.workflow_state === "graded" && s.score !== null && s.score !== undefined) return "graded";
	if (s.missing) return "missing";
	if (s.submitted_at && s.late) return "submitted late";
	if (s.submitted_at || s.workflow_state === "submitted" || s.workflow_state === "pending_review") return "submitted";
	return "not submitted";
}

function compactSubmission(s: Json | null | undefined) {
	if (!s) return null;
	return {
		status: submissionStatus(s),
		submitted_at: s.submitted_at ?? null,
		late: Boolean(s.late),
		missing: Boolean(s.missing),
		excused: Boolean(s.excused),
		score: s.score ?? null,
		grade: s.grade ?? null,
		graded_at: s.graded_at ?? null,
		attempt: s.attempt ?? null,
	};
}

export interface Course {
	id: number;
	name: string;
	code: string;
	term: string | null;
	current_score: number | null;
	current_grade: string | null;
	/** Whether the course-content tools work here (your only role is student). */
	content_readable: boolean;
}

export const COURSE_STATES = ["active", "completed", "all"] as const;
export type CourseState = (typeof COURSE_STATES)[number];

export async function listCourses(client: CanvasClient, state: CourseState = "active"): Promise<Course[]> {
	const query: Query = { "include[]": ["total_scores", "term"] };
	if (state === "all") query["state[]"] = ["available", "completed"];
	else query.enrollment_state = state;
	const courses = await client.list<Json>("/api/v1/courses", query);
	return courses
		.filter((c) => c && c.id && !c.access_restricted_by_date)
		.map((c) => {
			const enrollment = (c.enrollments ?? []).find((e: Json) => e.type === "student") ?? (c.enrollments ?? [])[0] ?? {};
			return {
				id: c.id,
				name: c.name,
				code: c.course_code,
				term: c.term?.name ?? null,
				current_score: enrollment.computed_current_score ?? null,
				current_grade: enrollment.computed_current_grade ?? null,
				content_readable: checkEnrollments(c.enrollments).allowed,
			};
		});
}

async function coursesById(client: CanvasClient, courseId?: string | number): Promise<Map<number, string>> {
	if (courseId !== undefined) {
		const id = canvasId(courseId);
		const course = await client.get<Json>(`/api/v1/courses/${id}`);
		return new Map([[Number(course.id), String(course.name)]]);
	}
	const courses = await listCourses(client);
	return new Map(courses.map((c) => [c.id, c.name]));
}

export function absolute(client: CanvasClient, url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		const full = new URL(url, client.base);
		return full.origin === client.base.origin ? full.toString() : null;
	} catch {
		return null;
	}
}

export async function dueSoon(client: CanvasClient, days: number, now = new Date()) {
	const end = new Date(now.getTime() + days * 86_400_000);
	const items = await client.list<Json>("/api/v1/planner/items", {
		start_date: now.toISOString(),
		end_date: end.toISOString(),
	});
	return items.map((item) => {
		const p = item.plannable ?? {};
		const s = item.submissions && typeof item.submissions === "object" ? item.submissions : null;
		return {
			type: item.plannable_type,
			title: p.title ?? p.name ?? null,
			course: item.context_name ?? null,
			course_id: item.course_id ?? null,
			due_at: p.due_at ?? item.plannable_date ?? null,
			points_possible: p.points_possible ?? null,
			status: s
				? s.excused
					? "excused"
					: s.graded
						? "graded"
						: s.missing
							? "missing"
							: s.submitted && s.late
								? "submitted late"
								: s.submitted
									? "submitted"
									: "not submitted"
				: null,
			marked_done: Boolean(item.planner_override?.marked_complete),
			url: absolute(client, item.html_url),
		};
	});
}

export const ASSIGNMENT_BUCKETS = ["upcoming", "overdue", "unsubmitted", "past", "future", "ungraded", "undated"] as const;
export type AssignmentBucket = (typeof ASSIGNMENT_BUCKETS)[number];

export async function listAssignments(client: CanvasClient, courseId: string | number | undefined, bucket?: AssignmentBucket) {
	const courses = await coursesById(client, courseId);
	const out: Json[] = [];
	for (const [id, name] of courses) {
		const assignments = await client.list<Json>(`/api/v1/courses/${id}/assignments`, {
			"include[]": ["submission"],
			order_by: "due_at",
			bucket,
		});
		for (const a of assignments) {
			out.push({
				id: a.id,
				course_id: id,
				course: name,
				name: a.name,
				due_at: a.due_at ?? null,
				lock_at: a.lock_at ?? null,
				points_possible: a.points_possible ?? null,
				submission_types: a.submission_types ?? [],
				submission: compactSubmission(a.submission),
				url: absolute(client, a.html_url),
			});
		}
	}
	return out;
}

export async function missingSubmissions(client: CanvasClient) {
	const items = await client.list<Json>("/api/v1/users/self/missing_submissions", {
		"include[]": ["course"],
		"filter[]": ["submittable"],
	});
	return items.map((a) => ({
		id: a.id,
		course_id: a.course_id,
		course: a.course?.name ?? null,
		name: a.name,
		due_at: a.due_at ?? null,
		points_possible: a.points_possible ?? null,
		url: absolute(client, a.html_url),
	}));
}

export async function submissions(client: CanvasClient, courseId: string | number, assignmentId?: string | number) {
	const course = canvasId(courseId);
	if (assignmentId !== undefined) {
		const assignment = canvasId(assignmentId);
		const s = await client.get<Json>(`/api/v1/courses/${course}/assignments/${assignment}/submissions/self`, {
			"include[]": ["assignment", "submission_comments"],
		});
		return [
			{
				assignment_id: s.assignment_id,
				assignment: s.assignment?.name ?? null,
				due_at: s.assignment?.due_at ?? null,
				points_possible: s.assignment?.points_possible ?? null,
				...compactSubmission(s),
				comments: (s.submission_comments ?? []).slice(-10).map((c: Json) => ({
					author: c.author_name ?? null,
					at: c.created_at ?? null,
					text: htmlToText(c.comment, 600),
				})),
				url: absolute(client, s.assignment?.html_url),
			},
		];
	}
	const list = await client.list<Json>(`/api/v1/courses/${course}/students/submissions`, {
		"student_ids[]": ["self"],
		"include[]": ["assignment"],
	});
	return list.map((s) => ({
		assignment_id: s.assignment_id,
		assignment: s.assignment?.name ?? null,
		due_at: s.assignment?.due_at ?? null,
		points_possible: s.assignment?.points_possible ?? null,
		...compactSubmission(s),
		url: absolute(client, s.assignment?.html_url),
	}));
}

export async function announcements(client: CanvasClient, courseId: string | number | undefined, days: number, now = new Date()) {
	const courses = await coursesById(client, courseId);
	if (courses.size === 0) return [];
	const start = new Date(now.getTime() - days * 86_400_000);
	const items = await client.list<Json>("/api/v1/announcements", {
		"context_codes[]": [...courses.keys()].map((id) => `course_${id}`),
		start_date: start.toISOString(),
		end_date: now.toISOString(),
		active_only: true,
	});
	return items
		.map((a) => {
			const id = Number(String(a.context_code ?? "").replace("course_", ""));
			return {
				id: a.id,
				course_id: id || null,
				course: courses.get(id) ?? null,
				title: a.title,
				posted_at: a.posted_at ?? a.delayed_post_at ?? null,
				author: a.author?.display_name ?? a.user_name ?? null,
				message: htmlToText(a.message),
				url: absolute(client, a.html_url),
			};
		})
		.sort((x, y) => String(y.posted_at).localeCompare(String(x.posted_at)));
}
