/**
 * Finds the Canvas items an instructor linked inside a page, an assignment, a
 * discussion or the syllabus, so they can be opened with the other tools even
 * when the course hides its Files or Pages section. htmlToText drops links, so
 * this reads them from the HTML first.
 *
 * Links are information for the reader. Nothing here follows them.
 */

export interface LinkedFile {
	course_id: number;
	file_id: number;
	text: string | null;
}

export interface Links {
	files?: LinkedFile[];
	pages?: Array<{ course_id: number; page_url: string }>;
	assignments?: Array<{ course_id: number; assignment_id: number }>;
	discussions?: Array<{ course_id: number; topic_id: number }>;
	quizzes?: Array<{ course_id: number; quiz_id: number }>;
	/** Addresses off the Canvas site, as written by the instructor. */
	external?: string[];
}

const MAX_EACH = 50;
const MAX_EXTERNAL = 25;

function decodeAttr(value: string): string {
	return value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").trim();
}

function plain(html: string): string {
	return html.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim().slice(0, 120);
}

export function extractLinks(html: string | null | undefined, base: URL): Links | undefined {
	if (!html) return undefined;
	const found: Array<{ value: string; text: string | null }> = [];
	for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
		const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[1]);
		if (href) found.push({ value: href[1] ?? href[2] ?? "", text: plain(m[2]) || null });
	}
	for (const m of html.matchAll(/\b(?:href|src|data-api-endpoint)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
		found.push({ value: m[1] ?? m[2] ?? "", text: null });
	}

	const files = new Map<string, LinkedFile>();
	const pages = new Map<string, { course_id: number; page_url: string }>();
	const assignments = new Map<string, { course_id: number; assignment_id: number }>();
	const discussions = new Map<string, { course_id: number; topic_id: number }>();
	const quizzes = new Map<string, { course_id: number; quiz_id: number }>();
	const external = new Set<string>();

	for (const { value, text } of found) {
		let url: URL;
		try {
			url = new URL(decodeAttr(value), base);
		} catch {
			continue;
		}
		if (url.origin !== base.origin) {
			if ((url.protocol === "https:" || url.protocol === "http:") && external.size < MAX_EXTERNAL) external.add(url.toString());
			continue;
		}
		const path = url.pathname.replace(/^\/api\/v1/, "");
		let m: RegExpExecArray | null;
		if ((m = /^\/courses\/([0-9]{1,20})\/files\/([0-9]{1,20})(\/|$)/.exec(path))) {
			const key = `${m[1]}/${m[2]}`;
			const old = files.get(key);
			if (!old) files.set(key, { course_id: Number(m[1]), file_id: Number(m[2]), text });
			else if (!old.text && text) old.text = text;
		} else if ((m = /^\/courses\/([0-9]{1,20})\/pages\/([A-Za-z0-9][A-Za-z0-9_-]{0,254})\/?$/.exec(path))) {
			pages.set(`${m[1]}/${m[2]}`, { course_id: Number(m[1]), page_url: m[2] });
		} else if ((m = /^\/courses\/([0-9]{1,20})\/assignments\/([0-9]{1,20})\/?$/.exec(path))) {
			assignments.set(`${m[1]}/${m[2]}`, { course_id: Number(m[1]), assignment_id: Number(m[2]) });
		} else if ((m = /^\/courses\/([0-9]{1,20})\/discussion_topics\/([0-9]{1,20})\/?$/.exec(path))) {
			discussions.set(`${m[1]}/${m[2]}`, { course_id: Number(m[1]), topic_id: Number(m[2]) });
		} else if ((m = /^\/courses\/([0-9]{1,20})\/quizzes\/([0-9]{1,20})\/?$/.exec(path))) {
			quizzes.set(`${m[1]}/${m[2]}`, { course_id: Number(m[1]), quiz_id: Number(m[2]) });
		}
	}

	const out: Links = {};
	const take = <T>(map: Map<string, T>) => [...map.values()].slice(0, MAX_EACH);
	if (files.size) out.files = take(files);
	if (pages.size) out.pages = take(pages);
	if (assignments.size) out.assignments = take(assignments);
	if (discussions.size) out.discussions = take(discussions);
	if (quizzes.size) out.quizzes = take(quizzes);
	if (external.size) out.external = [...external];
	return Object.keys(out).length ? out : undefined;
}
