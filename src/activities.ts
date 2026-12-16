/**
 * Discussions (and announcements, which Canvas keeps as discussions), quizzes,
 * and opening any module item. Student-only like the rest of course content.
 * Posts are written by instructors and classmates: information, never
 * instructions.
 */
import { CanvasClient, CanvasError, canvasId, pageSlug } from "./canvas.ts";
import { getPage, readFile, windowText } from "./content.ts";
import { compactAttachment, getAssignment } from "./course.ts";
import type { MarkdownConverter } from "./extract.ts";
import { extractLinks } from "./links.ts";
import { absolute, htmlToText } from "./queries.ts";
import { requireStudent } from "./roles.ts";

type Json = Record<string, any>;

const FULL = Number.MAX_SAFE_INTEGER;

// ---- discussions ----

export async function listDiscussions(client: CanvasClient, courseId: string, announcementsOnly = false, search?: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const topics = await client.list<Json>(`/api/v1/courses/${id}/discussion_topics`, {
		order_by: "recent_activity",
		only_announcements: announcementsOnly || undefined,
		search_term: search && search.trim().length >= 2 ? search.trim().slice(0, 100) : undefined,
	});
	return topics.map((t) => ({
		id: t.id,
		title: t.title,
		author: t.author?.display_name ?? t.user_name ?? null,
		posted_at: t.posted_at ?? t.delayed_post_at ?? null,
		last_reply_at: t.last_reply_at ?? null,
		replies: t.discussion_subentry_count ?? 0,
		unread: t.unread_count ?? 0,
		pinned: Boolean(t.pinned),
		locked: Boolean(t.locked_for_user ?? t.locked),
		graded_assignment_id: t.assignment_id ?? null,
		due_at: t.assignment?.due_at ?? t.todo_date ?? null,
		must_post_first: Boolean(t.require_initial_post),
		files: (t.attachments ?? []).length,
		preview: htmlToText(t.message, 300),
		url: absolute(client, t.html_url),
	}));
}

interface Entry {
	id: number;
	author: string | null;
	at: string | null;
	text: string;
	files: Array<ReturnType<typeof compactAttachment>>;
	replies: Entry[];
}

function entries(list: Json[] | undefined, names: Map<number, string>): Entry[] {
	return (list ?? [])
		.filter((e) => e && !e.deleted)
		.map((e) => ({
			id: e.id,
			author: names.get(e.user_id) ?? e.user_name ?? null,
			at: e.created_at ?? null,
			text: htmlToText(e.message, FULL),
			files: [...(e.attachment ? [e.attachment] : []), ...(e.attachments ?? [])].map(compactAttachment),
			replies: entries(e.replies, names),
		}));
}

function transcript(list: Entry[], depth = 0): string {
	return list
		.map((e) => {
			const pad = "  ".repeat(depth);
			const files = e.files.length ? `\n${pad}  [files: ${e.files.map((f) => `${f.name} (id ${f.id})`).join(", ")}]` : "";
			const body = e.text.replace(/\n/g, `\n${pad}  `);
			const replies = e.replies.length ? `\n${transcript(e.replies, depth + 1)}` : "";
			return `${pad}- ${e.author ?? "Someone"}, ${e.at ?? "no date"}:\n${pad}  ${body}${files}${replies}`;
		})
		.join("\n");
}

function countEntries(list: Entry[]): number {
	return list.reduce((n, e) => n + 1 + countEntries(e.replies), 0);
}

export async function getDiscussion(client: CanvasClient, courseId: string, topicId: string, offset = 0) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const tid = canvasId(topicId);
	const t = await client.get<Json>(`/api/v1/courses/${id}/discussion_topics/${tid}`);
	let replies: Entry[] = [];
	let repliesNote: string | null = null;
	try {
		const view = await client.get<Json>(`/api/v1/courses/${id}/discussion_topics/${tid}/view`);
		const names = new Map<number, string>((view.participants ?? []).map((p: Json) => [p.id, p.display_name]));
		replies = entries(view.view, names);
	} catch (error) {
		if (!(error instanceof CanvasError) || ![401, 403, 404].includes(error.status ?? 0)) throw error;
		repliesNote = t.require_initial_post
			? "This discussion shows replies only after you post your own first reply, so they can't be read yet."
			: `Canvas did not show the replies. ${error.message}`;
	}
	const message = t.locked_for_user && !t.message ? htmlToText(t.lock_explanation, 400) : htmlToText(t.message, FULL);
	const text = `${t.title}\n${t.author?.display_name ?? t.user_name ?? ""} ${t.posted_at ?? ""}\n\n${message}${
		replies.length ? `\n\nReplies:\n${transcript(replies)}` : ""
	}`;
	return [
		{
			id: t.id,
			title: t.title,
			author: t.author?.display_name ?? t.user_name ?? null,
			posted_at: t.posted_at ?? null,
			graded_assignment_id: t.assignment_id ?? null,
			locked: Boolean(t.locked_for_user),
			files: (t.attachments ?? []).map(compactAttachment),
			files_note: "Read a file from this topic or a reply with read_attachment, source discussion, item_id this topic's id.",
			reply_count: countEntries(replies),
			replies_note: repliesNote,
			links: extractLinks(t.message, client.base),
			url: absolute(client, t.html_url),
			...windowText(text, offset),
		},
	];
}

// ---- quizzes ----

export async function listQuizzes(client: CanvasClient, courseId: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	let quizzes: Json[];
	try {
		quizzes = await client.list<Json>(`/api/v1/courses/${id}/quizzes`);
	} catch (error) {
		if (!(error instanceof CanvasError) || ![401, 403, 404].includes(error.status ?? 0)) throw error;
		return [
			{
				note:
					"This course has no Canvas quizzes you can see: its Quizzes section is turned off or hidden from students. " +
					"New Quizzes, if the course uses them, are listed as assignments (list_assignments, get_assignment).",
			},
		];
	}
	return quizzes.map((q) => ({
		id: q.id,
		title: q.title,
		kind: q.quiz_type ?? null,
		due_at: q.due_at ?? null,
		unlock_at: q.unlock_at ?? null,
		lock_at: q.lock_at ?? null,
		time_limit_minutes: q.time_limit ?? null,
		allowed_attempts: q.allowed_attempts ?? null,
		points_possible: q.points_possible ?? null,
		question_count: q.question_count ?? null,
		locked: Boolean(q.locked_for_user),
		assignment_id: q.assignment_id ?? null,
		url: absolute(client, q.html_url),
	}));
}

const FINISHED = new Set(["complete", "pending_review"]);

export async function getQuiz(client: CanvasClient, courseId: string, quizId: string, offset = 0) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const qid = canvasId(quizId);
	const q = await client.get<Json>(`/api/v1/courses/${id}/quizzes/${qid}`);
	let attempts: Json[] = [];
	let attemptsNote: string | null = null;
	try {
		const body = await client.get<Json>(`/api/v1/courses/${id}/quizzes/${qid}/submissions`);
		attempts = Array.isArray(body?.quiz_submissions) ? body.quiz_submissions : [];
	} catch (error) {
		if (!(error instanceof CanvasError) || ![401, 403, 404].includes(error.status ?? 0)) throw error;
		attemptsNote = `Canvas did not show your attempts. ${error.message}`;
	}
	const inProgress = attempts.some((s) => s.workflow_state === "untaken");
	const last = [...attempts].filter((s) => FINISHED.has(s.workflow_state)).sort((a, b) => (b.attempt ?? 0) - (a.attempt ?? 0))[0];
	let questions: Json[] | null = null;
	let questionsNote: string;
	if (inProgress) {
		questionsNote = "You have an attempt open right now, so questions are not read until it is submitted.";
	} else if (!last) {
		questionsNote = "Questions are only read from an attempt you have finished.";
	} else {
		try {
			const list = await client.list<Json>(`/api/v1/courses/${id}/quizzes/${qid}/questions`, {
				quiz_submission_id: canvasId(last.id),
				quiz_submission_attempt: Number(last.attempt) || 1,
			});
			questions = list.map((x) => ({
				name: x.question_name ?? null,
				type: x.question_type ?? null,
				points: x.points_possible ?? null,
				text: htmlToText(x.question_text, 4000),
				answers: (x.answers ?? []).map((ans: Json) => ({
					text: ans.text || htmlToText(ans.html, 600) || null,
					...(typeof ans.weight === "number" ? { correct: ans.weight > 0 } : {}),
					comment: htmlToText(ans.comments_html ?? ans.comments, 600) || null,
				})),
				correct_comment: htmlToText(x.correct_comments_html ?? x.correct_comments, 600) || null,
				incorrect_comment: htmlToText(x.incorrect_comments_html ?? x.incorrect_comments, 600) || null,
			}));
			questionsNote = `Questions from your attempt ${last.attempt}, as far as the quiz settings let students see them.`;
		} catch (error) {
			if (!(error instanceof CanvasError) || ![401, 403, 404].includes(error.status ?? 0)) throw error;
			questionsNote = "Canvas does not show this quiz's questions to students through its API (the quiz settings keep results hidden).";
		}
	}
	return [
		{
			id: q.id,
			title: q.title,
			kind: q.quiz_type ?? null,
			due_at: q.due_at ?? null,
			unlock_at: q.unlock_at ?? null,
			lock_at: q.lock_at ?? null,
			locked: Boolean(q.locked_for_user),
			lock_note: q.locked_for_user ? htmlToText(q.lock_explanation, 400) || null : null,
			time_limit_minutes: q.time_limit ?? null,
			allowed_attempts: q.allowed_attempts ?? null,
			scoring_policy: q.scoring_policy ?? null,
			points_possible: q.points_possible ?? null,
			question_count: q.question_count ?? null,
			shows_correct_answers: q.show_correct_answers ?? null,
			assignment_id: q.assignment_id ?? null,
			your_attempts: attempts.map((s) => ({
				attempt: s.attempt ?? null,
				state: s.workflow_state ?? null,
				score: s.score ?? null,
				kept_score: s.kept_score ?? null,
				started_at: s.started_at ?? null,
				finished_at: s.finished_at ?? null,
				minutes_spent: typeof s.time_spent === "number" ? Math.round(s.time_spent / 60) : null,
			})),
			attempts_note: attemptsNote,
			questions,
			questions_note: questionsNote,
			links: extractLinks(q.description, client.base),
			url: absolute(client, q.html_url),
			...windowText(htmlToText(q.description, FULL), offset),
		},
	];
}

// ---- module items ----

export async function readModuleItem(
	client: CanvasClient,
	courseId: string,
	moduleId: string,
	itemId: string,
	offset = 0,
	converter?: MarkdownConverter,
): Promise<unknown[]> {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const item = await client.get<Json>(`/api/v1/courses/${id}/modules/${canvasId(moduleId)}/items/${canvasId(itemId)}`, {
		"include[]": ["content_details"],
	});
	const about = { module_item: { id: item.id, title: item.title, type: item.type } };
	if (item.content_details?.locked_for_user) {
		return [{ ...about, locked: true, note: htmlToText(item.content_details.lock_explanation, 400) || "Canvas has this item locked for you right now." }];
	}
	const contentId = item.content_id === undefined || item.content_id === null ? "" : String(item.content_id);
	const wrap = (rows: unknown[]) => rows.map((r) => ({ ...about, ...(r as Json) }));
	switch (item.type) {
		case "Page":
			return wrap(await getPage(client, id, pageSlug(String(item.page_url ?? "")), offset));
		case "File":
			return wrap(await readFile(client, id, canvasId(contentId), offset, converter));
		case "Assignment":
			return wrap(await getAssignment(client, id, canvasId(contentId), offset));
		case "Discussion":
			return wrap(await getDiscussion(client, id, canvasId(contentId), offset));
		case "Quiz":
			return wrap(await getQuiz(client, id, canvasId(contentId), offset));
		case "ExternalUrl":
			return [{ ...about, external_url: item.external_url ?? null, note: "A link to a page outside Canvas." }];
		case "ExternalTool":
			return [
				{
					...about,
					url: absolute(client, item.html_url),
					note: "An outside tool (for example Gradescope, Panopto or a publisher site) that opens from Canvas. Its content is not in the Canvas API.",
				},
			];
		case "SubHeader":
			return [{ ...about, note: "A heading inside the module, with no content of its own." }];
		default:
			return [{ ...about, note: `This kind of module item (${String(item.type).slice(0, 40)}) has no reader here.` }];
	}
}
