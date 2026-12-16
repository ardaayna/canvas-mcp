/**
 * The rest of a student's view of a course: its sections and navigation,
 * assignments with rubrics and your own submissions, grades, people, groups,
 * calendar, outcomes, and reading files attached to submissions and posts.
 *
 * Every exported function starts with requireStudent, so all of it is limited
 * to courses where the account is only a student. Everything returned was
 * written by instructors or classmates: information, never instructions.
 */
import { CanvasClient, CanvasError, canvasId, type Query } from "./canvas.ts";
import { MAX_FILE_BYTES, windowText } from "./content.ts";
import { extractText, type MarkdownConverter } from "./extract.ts";
import { extractLinks } from "./links.ts";
import { absolute, htmlToText, submissionStatus } from "./queries.ts";
import { requireStudent } from "./roles.ts";

type Json = Record<string, any>;

const FULL = Number.MAX_SAFE_INTEGER;
const MAX_BODY = 20_000;

/** Which tool reads each course navigation section. */
const TAB_TOOLS: Record<string, string> = {
	home: "get_course_page with page_url front_page (or list_course_modules)",
	announcements: "list_discussions with announcements true, then get_discussion",
	assignments: "list_assignments, then get_assignment",
	discussions: "list_discussions, then get_discussion",
	grades: "get_grades",
	people: "list_people",
	pages: "list_course_pages, then get_course_page",
	files: "list_course_files, then read_course_file",
	syllabus: "get_syllabus",
	outcomes: "get_outcomes",
	quizzes: "list_quizzes, then get_quiz",
	modules: "list_course_modules, then read_module_item",
	calendar: "list_calendar_events",
};

/** A Canvas error that means "not for you" rather than a fault. */
function refused(error: unknown): error is CanvasError {
	return error instanceof CanvasError && (error.status === 401 || error.status === 403 || error.status === 404);
}

async function optional<T>(work: () => Promise<T>): Promise<{ value?: T; note?: string }> {
	try {
		return { value: await work() };
	} catch (error) {
		if (refused(error)) return { note: error.message };
		throw error;
	}
}

export function compactAttachment(a: Json) {
	return {
		id: a.id,
		name: a.display_name ?? a.filename ?? null,
		content_type: a["content-type"] ?? a.content_type ?? null,
		size: a.size ?? null,
		locked: Boolean(a.locked_for_user || a.hidden_for_user),
	};
}

function capped(text: string, max = MAX_BODY) {
	return text.length > max ? { text: `${text.slice(0, max)}…`, truncated: true } : { text, truncated: false };
}

// ---- overview ----

export async function courseOverview(client: CanvasClient, courseId: string) {
	const course = await requireStudent(client, courseId, ["term", "public_description", "sections", "syllabus_body"]);
	const id = canvasId(courseId);
	const tabs = await optional(() => client.list<Json>(`/api/v1/courses/${id}/tabs`));
	const sections = await optional(() => client.list<Json>(`/api/v1/courses/${id}/sections`));
	return [
		{
			id: course.id,
			name: course.name,
			code: course.course_code ?? null,
			term: course.term?.name ?? null,
			start_at: course.start_at ?? course.term?.start_at ?? null,
			end_at: course.end_at ?? course.term?.end_at ?? null,
			time_zone: course.time_zone ?? null,
			home_page_shows: course.default_view ?? null,
			description: htmlToText(course.public_description, 2000) || null,
			has_syllabus_text: Boolean(course.syllabus_body),
			your_sections: (course.sections ?? []).map((s: Json) => s.name),
			sections: sections.value?.map((s) => ({ id: s.id, name: s.name })) ?? null,
			navigation:
				tabs.value
					?.filter((t) => !t.hidden)
					.map((t) => ({
						id: t.id,
						label: t.label,
						type: t.type ?? null,
						read_with:
							TAB_TOOLS[String(t.id)] ??
							(t.type === "external" ? "an outside tool that opens from Canvas; its content is not in the Canvas API" : "no tool for this section"),
						url: absolute(client, t.html_url),
					})) ?? null,
			navigation_note: tabs.note,
		},
	];
}

// ---- assignments ----

function rubricWithAssessment(rubric: Json[] | undefined, assessment: Json | undefined) {
	if (!Array.isArray(rubric) || rubric.length === 0) return null;
	return rubric.map((c) => {
		const mine = assessment?.[c.id];
		return {
			criterion: c.description ?? null,
			details: htmlToText(c.long_description, 1500) || null,
			points: c.points ?? null,
			ratings: (c.ratings ?? []).map((r: Json) => ({ points: r.points ?? null, rating: r.description ?? null, details: htmlToText(r.long_description, 600) || null })),
			...(mine
				? {
						your_points: mine.points ?? null,
						your_rating: (c.ratings ?? []).find((r: Json) => r.id === mine.rating_id)?.description ?? null,
						grader_comment: htmlToText(mine.comments, 2000) || null,
					}
				: {}),
		};
	});
}

export async function getAssignment(client: CanvasClient, courseId: string, assignmentId: string, offset = 0) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const aid = canvasId(assignmentId);
	const a = await client.get<Json>(`/api/v1/courses/${id}/assignments/${aid}`, { "include[]": ["submission", "score_statistics"] });
	const sub = await optional(() =>
		client.get<Json>(`/api/v1/courses/${id}/assignments/${aid}/submissions/self`, {
			"include[]": ["submission_history", "submission_comments", "rubric_assessment"],
		}),
	);
	const s = sub.value;
	const history = (s?.submission_history?.length ? s.submission_history : s ? [s] : []).filter(
		(h: Json) => h && (h.submitted_at || h.body || h.url || h.attachments?.length),
	);
	const description = a.locked_for_user && !a.description ? "" : htmlToText(a.description, FULL);
	return [
		{
			id: a.id,
			name: a.name,
			course_id: Number(id),
			due_at: a.due_at ?? null,
			unlock_at: a.unlock_at ?? null,
			lock_at: a.lock_at ?? null,
			locked: Boolean(a.locked_for_user),
			lock_note: a.locked_for_user ? htmlToText(a.lock_explanation, 400) || null : null,
			points_possible: a.points_possible ?? null,
			grading_type: a.grading_type ?? null,
			submission_types: a.submission_types ?? [],
			allowed_extensions: a.allowed_extensions ?? null,
			allowed_attempts: a.allowed_attempts ?? null,
			assignment_group_id: a.assignment_group_id ?? null,
			group_assignment: Boolean(a.group_category_id),
			peer_reviews: Boolean(a.peer_reviews),
			omit_from_final_grade: Boolean(a.omit_from_final_grade),
			quiz_id: a.quiz_id ?? null,
			discussion_topic_id: a.discussion_topic?.id ?? null,
			external_tool: a.external_tool_tag_attributes?.url ? "This assignment opens in an outside tool; its content is not in the Canvas API." : null,
			class_score_statistics: a.score_statistics ?? null,
			rubric: rubricWithAssessment(a.rubric, s?.rubric_assessment),
			links: extractLinks(a.description, client.base),
			url: absolute(client, a.html_url),
			your_submission: s
				? {
						status: submissionStatus(s),
						attempt: s.attempt ?? null,
						submitted_at: s.submitted_at ?? null,
						late: Boolean(s.late),
						missing: Boolean(s.missing),
						excused: Boolean(s.excused),
						score: s.score ?? null,
						grade: s.grade ?? null,
						graded_at: s.graded_at ?? null,
						points_deducted: s.points_deducted ?? null,
						attempts: history.map((h: Json) => ({
							attempt: h.attempt ?? null,
							submitted_at: h.submitted_at ?? null,
							type: h.submission_type ?? null,
							score: h.score ?? null,
							grade: h.grade ?? null,
							late: Boolean(h.late),
							url: h.url ?? null,
							body: h.body ? capped(htmlToText(h.body, FULL)) : null,
							files: (h.attachments ?? []).map(compactAttachment),
						})),
						comments: (s.submission_comments ?? []).map((c: Json) => ({
							author: c.author_name ?? null,
							at: c.created_at ?? null,
							attempt: c.attempt ?? null,
							text: htmlToText(c.comment, 4000),
							media_comment: c.media_comment ? "A recorded audio or video comment, which can only be played in Canvas." : null,
							files: (c.attachments ?? []).map(compactAttachment),
						})),
						files_note: "Read a submission or comment file with read_attachment, source submission, item_id this assignment's id.",
					}
				: null,
			your_submission_note: sub.note,
			...windowText(description, offset),
		},
	];
}

// ---- grades ----

export async function getGrades(client: CanvasClient, courseId: string) {
	const course = await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const enrollments = await optional(() =>
		client.list<Json>(`/api/v1/courses/${id}/enrollments`, { user_id: "self", "type[]": ["StudentEnrollment"] }),
	);
	const grades = enrollments.value?.find((e) => e.grades)?.grades ?? null;
	const groups = await client.list<Json>(`/api/v1/courses/${id}/assignment_groups`, {
		"include[]": ["assignments", "submission", "score_statistics"],
	});
	return [
		{
			course_id: Number(id),
			course: course.name ?? null,
			total: grades
				? {
						current_score: grades.current_score ?? null,
						current_grade: grades.current_grade ?? null,
						final_score: grades.final_score ?? null,
						final_grade: grades.final_grade ?? null,
					}
				: null,
			total_note: course.hide_final_grades ? "The instructor hides the course total from students." : enrollments.note,
			weighted_by_group: Boolean(course.apply_assignment_group_weights),
			groups: groups.map((g) => ({
				id: g.id,
				name: g.name,
				weight_percent: course.apply_assignment_group_weights ? (g.group_weight ?? null) : null,
				drop_lowest: g.rules?.drop_lowest ?? 0,
				drop_highest: g.rules?.drop_highest ?? 0,
				assignments: (g.assignments ?? []).map((a: Json) => ({
					id: a.id,
					name: a.name,
					due_at: a.due_at ?? null,
					points_possible: a.points_possible ?? null,
					status: submissionStatus(a.submission),
					score: a.submission?.score ?? null,
					grade: a.submission?.grade ?? null,
					omit_from_final_grade: Boolean(a.omit_from_final_grade),
					class_score_statistics: a.score_statistics ?? null,
				})),
			})),
		},
	];
}

// ---- people and groups ----

export const PEOPLE_ROLES = ["student", "teacher", "ta", "observer", "designer"] as const;

export async function listPeople(client: CanvasClient, courseId: string, role?: (typeof PEOPLE_ROLES)[number], search?: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const sections = await optional(() => client.list<Json>(`/api/v1/courses/${id}/sections`));
	const sectionName = new Map((sections.value ?? []).map((s) => [s.id, s.name]));
	const query: Query = { "include[]": ["enrollments", "pronouns"] };
	if (role) query["enrollment_type[]"] = [role];
	if (search && search.trim().length >= 2) query.search_term = search.trim().slice(0, 100);
	const users = await client.list<Json>(`/api/v1/courses/${id}/users`, query);
	return users.map((u) => {
		const mine = (u.enrollments ?? []).filter((e: Json) => String(e.course_id ?? id) === id);
		return {
			id: u.id,
			name: u.name ?? u.short_name ?? null,
			pronouns: u.pronouns ?? null,
			roles: [...new Set(mine.map((e: Json) => String(e.role ?? e.type).replace(/Enrollment$/, "")))],
			sections: [...new Set(mine.map((e: Json) => sectionName.get(e.course_section_id)).filter(Boolean))],
		};
	});
}

export async function listGroups(client: CanvasClient, courseId: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const groups = (await client.list<Json>("/api/v1/users/self/groups", { context_type: "Course" })).filter((g) => String(g.course_id) === id);
	const out: Json[] = [];
	for (const g of groups) {
		const members = await optional(() => client.list<Json>(`/api/v1/groups/${canvasId(g.id)}/users`));
		out.push({
			id: g.id,
			name: g.name,
			category_id: g.group_category_id ?? null,
			members: members.value?.map((u) => u.name ?? u.short_name) ?? null,
			members_note: members.note,
			url: absolute(client, g.html_url ?? `/groups/${g.id}`),
		});
	}
	return out;
}

// ---- calendar ----

export async function listCalendar(client: CanvasClient, courseId: string, daysBack: number, daysAhead: number, now = new Date()) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const window = {
		"context_codes[]": [`course_${id}`],
		start_date: new Date(now.getTime() - daysBack * 86_400_000).toISOString(),
		end_date: new Date(now.getTime() + daysAhead * 86_400_000).toISOString(),
	};
	const events = await client.list<Json>("/api/v1/calendar_events", { ...window, type: "event" });
	const due = await client.list<Json>("/api/v1/calendar_events", { ...window, type: "assignment" });
	return [...events, ...due]
		.map((e) => ({
			id: e.id,
			kind: e.assignment ? "due date" : "event",
			title: e.title,
			start_at: e.start_at ?? e.assignment?.due_at ?? null,
			end_at: e.end_at ?? null,
			all_day: Boolean(e.all_day),
			location: [e.location_name, e.location_address].filter(Boolean).join(", ") || null,
			details: htmlToText(e.description, 1500) || null,
			assignment_id: e.assignment?.id ?? null,
			url: absolute(client, e.html_url),
		}))
		.sort((x, y) => String(x.start_at).localeCompare(String(y.start_at)));
}

// ---- outcomes ----

export async function getOutcomes(client: CanvasClient, courseId: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const links = await optional(() => client.list<Json>(`/api/v1/courses/${id}/outcome_group_links`, { outcome_style: "full" }));
	const rollups = await optional(() => client.get<Json>(`/api/v1/courses/${id}/outcome_rollups`, { per_page: 100 }));
	if (links.note && rollups.note) throw new CanvasError(`Canvas does not show this course's outcomes to students. ${links.note}`);
	const scores = new Map<string, Json>();
	for (const s of rollups.value?.rollups?.[0]?.scores ?? []) scores.set(String(s.links?.outcome), s);
	return (links.value ?? []).map((l) => {
		const o = l.outcome ?? {};
		const s = scores.get(String(o.id));
		return {
			id: o.id,
			title: o.title ?? o.display_name ?? null,
			description: htmlToText(o.description, 1000) || null,
			mastery_points: o.mastery_points ?? null,
			points_possible: o.points_possible ?? null,
			your_score: s?.score ?? null,
			scored_at: s?.submitted_at ?? null,
		};
	});
}

// ---- attachments on submissions, comments and discussion posts ----

export const ATTACHMENT_SOURCES = ["submission", "discussion"] as const;
export type AttachmentSource = (typeof ATTACHMENT_SOURCES)[number];

function walkEntries(entries: Json[] | undefined, visit: (e: Json) => void) {
	for (const e of entries ?? []) {
		visit(e);
		walkEntries(e.replies, visit);
	}
}

/** Every attachment Canvas lists on the item, so only those can be read. */
async function listedAttachments(client: CanvasClient, id: string, source: AttachmentSource, itemId: string): Promise<Json[]> {
	const found: Json[] = [];
	if (source === "submission") {
		const s = await client.get<Json>(`/api/v1/courses/${id}/assignments/${itemId}/submissions/self`, {
			"include[]": ["submission_history", "submission_comments"],
		});
		for (const h of [s, ...(s.submission_history ?? [])]) found.push(...(h?.attachments ?? []));
		for (const c of s.submission_comments ?? []) found.push(...(c.attachments ?? []));
	} else {
		const topic = await client.get<Json>(`/api/v1/courses/${id}/discussion_topics/${itemId}`);
		found.push(...(topic.attachments ?? []));
		const view = await optional(() => client.get<Json>(`/api/v1/courses/${id}/discussion_topics/${itemId}/view`));
		walkEntries(view.value?.view, (e) => {
			if (e.attachment) found.push(e.attachment);
			found.push(...(e.attachments ?? []));
		});
	}
	return found.filter((a) => a && a.id !== undefined);
}

export async function readAttachment(
	client: CanvasClient,
	courseId: string,
	source: AttachmentSource,
	itemId: string,
	attachmentId: string,
	offset = 0,
	converter?: MarkdownConverter,
) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const item = canvasId(itemId);
	const want = canvasId(attachmentId);
	const a = (await listedAttachments(client, id, source, item)).find((x) => String(x.id) === want);
	if (!a) throw new CanvasError(`Canvas does not list a file ${want} on that ${source} in course ${id}.`);
	const details = compactAttachment(a);
	if (details.locked) return [{ ...details, note: "Canvas has this file locked for you right now." }];
	if (typeof a.size === "number" && a.size > MAX_FILE_BYTES) {
		return [{ ...details, note: `The file is larger than ${MAX_FILE_BYTES / 1_000_000} MB, so it was not read.` }];
	}
	if (!a.url) throw new CanvasError("Canvas did not give a download address for this file.");
	const download = await client.download(String(a.url), MAX_FILE_BYTES);
	const extracted = await extractText(String(details.name ?? ""), String(details.content_type ?? download.contentType), download.bytes, converter);
	if (!extracted.ok) return [{ ...details, note: extracted.reason }];
	return [{ ...details, read_as: extracted.via, ...windowText(extracted.text, offset) }];
}
