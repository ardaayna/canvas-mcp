/**
 * The student-only gate for course content (pages, files, modules, syllabus).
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
}

const ROLE_NAMES: Record<string, string> = {
	student: "student",
	ta: "TA",
	teacher: "teacher",
	designer: "designer",
	observer: "observer",
};

/**
 * Allowed only when the account has at least one active enrollment in the
 * course and every active enrollment is an ordinary student enrollment.
 * A student enrollment alongside any other role (TA, grader, teacher,
 * designer, observer, a custom role) is refused, because the other role can
 * see material students cannot.
 */
export function checkEnrollments(enrollments: unknown): RoleCheck {
	const list = Array.isArray(enrollments) ? (enrollments as Json[]) : [];
	const active = list.filter((e) => e && (e.enrollment_state === undefined || e.enrollment_state === null || e.enrollment_state === "active"));
	const roles = active.map((e) => {
		const type = String(e.type ?? "").replace(/Enrollment$/i, "").toLowerCase();
		const role = e.role === undefined || e.role === null ? undefined : String(e.role);
		if (type === "student") return role === undefined || role === "StudentEnrollment" ? "student" : role;
		if (role && !/Enrollment$/.test(role)) return role; // a custom role, like "Grader"
		return ROLE_NAMES[type] ?? (type || "unknown");
	});
	const allowed = roles.length > 0 && roles.every((r) => r === "student");
	return { allowed, roles: [...new Set(roles)] };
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
			`Course ${id}: course content (pages, files, modules, syllabus) is only read for courses where your only role is student. ` +
				`Canvas lists you here as: ${found}. The assignment, submission and announcement tools still work for this course.`,
		);
	}
	return course;
}
