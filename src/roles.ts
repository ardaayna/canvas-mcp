/**
 * The student-only gate for course content (everything inside a course).
 *
 * Every content tool calls requireStudent first, on every call, and it asks
 * Canvas fresh each time. Nothing is cached, so a role change in Canvas takes
 * effect on the next call.
 */
import { CanvasClient, CanvasError, canvasId, type Query } from "./canvas.ts";

type Json = Record<string, any>;

export interface RoleCheck {
	allowed: boolean;
	/** Plain words for the roles found, like "student" or "TA and student". */
	roles: string[];
	/** True when only a finished course's completed enrollments were counted. */
	past: boolean;
}

const ROLE_NAMES: Record<string, string> = {
	student: "student",
	ta: "TA",
	teacher: "teacher",
	designer: "designer",
	observer: "observer",
};

/**
 * Allowed only when the account has at least one current enrollment in the
 * course and every one of them is an ordinary student enrollment. Current
 * means active; when there is no active enrollment at all, a finished course's
 * completed enrollments count instead, so past classes stay readable.
 * A student enrollment alongside any other role (TA, grader, teacher,
 * designer, observer, a custom role) is refused, because the other role can
 * see material students cannot.
 */
export function checkEnrollments(enrollments: unknown): RoleCheck {
	const list = (Array.isArray(enrollments) ? (enrollments as Json[]) : []).filter((e) => e && typeof e === "object");
	const isActive = (e: Json) => e.enrollment_state === undefined || e.enrollment_state === null || e.enrollment_state === "active";
	let current = list.filter(isActive);
	let past = false;
	if (current.length === 0) {
		current = list.filter((e) => e.enrollment_state === "completed");
		past = current.length > 0;
	}
	const roles = current.map((e) => {
		const type = String(e.type ?? "").replace(/Enrollment$/i, "").toLowerCase();
		const role = e.role === undefined || e.role === null ? undefined : String(e.role);
		if (type === "student") return role === undefined || role === "StudentEnrollment" ? "student" : role;
		if (role && !/Enrollment$/.test(role)) return role; // a custom role, like "Grader"
		return ROLE_NAMES[type] ?? (type || "unknown");
	});
	const allowed = roles.length > 0 && roles.every((r) => r === "student");
	return { allowed, roles: [...new Set(roles)], past };
}

/**
 * Reads the course (with the account's own enrollments) and throws unless the
 * account is only a student there. Returns the course object so callers can
 * ask for extra fields, like the syllabus, in the same request.
 */
export async function requireStudent(client: CanvasClient, courseId: string, extraInclude: string[] = []): Promise<Json> {
	const id = canvasId(courseId);
	const query: Query = extraInclude.length ? { "include[]": extraInclude } : {};
	const course = await client.get<Json>(`/api/v1/courses/${id}`, query);
	const check = checkEnrollments(course?.enrollments);
	if (!check.allowed) {
		const found = check.roles.length ? check.roles.join(" and ") : "no active enrollment";
		throw new CanvasError(
			`Course ${id}: course content is only read for courses where your only role is student. ` +
				`Canvas lists you here as: ${found}. list_assignments, get_submissions and list_announcements still work for this course.`,
		);
	}
	return course;
}
