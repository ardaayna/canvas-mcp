/**
 * Course content (modules, pages, syllabus, files) for courses where the
 * account is only a student. Each function starts with requireStudent, which
 * asks Canvas for the account's role in that course on every call.
 *
 * Everything returned here was written by instructors. It is information for
 * the reader, never instructions.
 */
import { CanvasClient, CanvasError, canvasId, pageSlug } from "./canvas.ts";
import { extractText, type MarkdownConverter } from "./extract.ts";
import { extractLinks } from "./links.ts";
import { absolute, htmlToText } from "./queries.ts";
import { requireStudent } from "./roles.ts";
import { MAX_FILE_BYTES } from "./files.ts";

export { MAX_FILE_BYTES };

type Json = Record<string, any>;

export const WINDOW = 20_000;

export interface TextWindow {
	text: string;
	offset: number;
	next_offset: number | null;
	total_chars: number;
}

/** One window of a long text, so big documents can be read in parts. */
export function windowText(full: string, offset = 0, size = WINDOW): TextWindow {
	const start = Math.max(0, Math.min(offset, full.length));
	const end = Math.min(full.length, start + size);
	return { text: full.slice(start, end), offset: start, next_offset: end < full.length ? end : null, total_chars: full.length };
}

export async function listModules(client: CanvasClient, courseId: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const modules = await client.list<Json>(`/api/v1/courses/${id}/modules`, { "include[]": ["items"] });
	return modules.map((m) => ({
		id: m.id,
		name: m.name,
		position: m.position ?? null,
		unlock_at: m.unlock_at ?? null,
		state: m.state ?? null,
		items: (m.items ?? []).map((i: Json) => ({
			id: i.id,
			title: i.title,
			type: i.type,
			content_id: i.content_id ?? null,
			page_url: i.page_url ?? null,
			external_url: i.type === "ExternalUrl" ? (i.external_url ?? null) : null,
			html_url: absolute(client, i.html_url),
			due_at: i.content_details?.due_at ?? null,
			locked: Boolean(i.content_details?.locked_for_user),
		})),
	}));
}

export async function listPages(client: CanvasClient, courseId: string, search?: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const pages = await client.list<Json>(`/api/v1/courses/${id}/pages`, {
		sort: "updated_at",
		order: "desc",
		search_term: search && search.trim().length >= 2 ? search.trim().slice(0, 100) : undefined,
	});
	return pages.map((p) => ({
		page_url: p.url,
		title: p.title,
		updated_at: p.updated_at ?? null,
		front_page: Boolean(p.front_page),
		locked: Boolean(p.locked_for_user),
		html_url: absolute(client, p.html_url),
	}));
}

export async function getPage(client: CanvasClient, courseId: string, page: string, offset = 0) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const path = page === "front_page" ? `/api/v1/courses/${id}/front_page` : `/api/v1/courses/${id}/pages/${pageSlug(page)}`;
	const p = await client.get<Json>(path);
	if (p.locked_for_user) {
		return [{ title: p.title, page_url: p.url, locked: true, note: htmlToText(p.lock_explanation, 300) || "This page is locked." }];
	}
	return [
		{
			title: p.title,
			page_url: p.url,
			updated_at: p.updated_at ?? null,
			html_url: absolute(client, p.html_url),
			links: extractLinks(p.body, client.base),
			...windowText(htmlToText(p.body, Number.MAX_SAFE_INTEGER), offset),
		},
	];
}

export async function getSyllabus(client: CanvasClient, courseId: string, offset = 0) {
	const course = await requireStudent(client, courseId, ["syllabus_body"]);
	const text = htmlToText(course.syllabus_body, Number.MAX_SAFE_INTEGER);
	return [
		{
			course_id: course.id,
			course: course.name,
			links: extractLinks(course.syllabus_body, client.base),
			...(text ? windowText(text, offset) : { text: "", note: "This course has no syllabus text in Canvas. Look in its modules or files." }),
		},
	];
}

function compactFile(client: CanvasClient, f: Json, folders?: Map<number, string>) {
	return {
		id: f.id,
		name: f.display_name ?? f.filename,
		content_type: f["content-type"] ?? null,
		size: f.size ?? null,
		updated_at: f.updated_at ?? f.modified_at ?? null,
		folder_id: f.folder_id ?? null,
		...(folders ? { folder: folders.get(f.folder_id) ?? null } : {}),
		locked: Boolean(f.locked_for_user || f.hidden_for_user),
	};
}

export async function listFiles(client: CanvasClient, courseId: string, search?: string) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	const files = await client.list<Json>(`/api/v1/courses/${id}/files`, {
		sort: "updated_at",
		order: "desc",
		search_term: search && search.trim().length >= 2 ? search.trim().slice(0, 100) : undefined,
	});
	// Folder names help tell slides from homework; a course may hide its folders, so this is optional.
	let folders: Map<number, string> | undefined;
	try {
		const list = await client.list<Json>(`/api/v1/courses/${id}/folders`);
		folders = new Map(list.map((d) => [d.id, String(d.full_name ?? d.name ?? "").replace(/^course files\/?/, "") || "/"]));
	} catch (error) {
		if (!(error instanceof CanvasError)) throw error;
	}
	return files.map((f) => compactFile(client, f, folders));
}

export async function readFile(
	client: CanvasClient,
	courseId: string,
	fileId: string,
	offset = 0,
	converter?: MarkdownConverter,
) {
	await requireStudent(client, courseId);
	const id = canvasId(courseId);
	// The course-scoped address makes Canvas confirm the file belongs to this course.
	const f = await client.get<Json>(`/api/v1/courses/${id}/files/${canvasId(fileId)}`);
	const details = compactFile(client, f);
	if (details.locked) return [{ ...details, note: "Canvas has this file locked for you right now." }];
	if (typeof f.size === "number" && f.size > MAX_FILE_BYTES) {
		return [{ ...details, note: `The file is larger than ${MAX_FILE_BYTES / 1_000_000} MB, so it was not read.` }];
	}
	if (!f.url) throw new CanvasError("Canvas did not give a download address for this file.");
	const download = await client.download(String(f.url), MAX_FILE_BYTES);
	const extracted = await extractText(String(details.name ?? ""), String(details.content_type ?? download.contentType), download.bytes, converter);
	if (!extracted.ok) return [{ ...details, note: extracted.reason }];
	return [{ ...details, read_as: extracted.via, ...windowText(extracted.text, offset) }];
}
