/**
 * Finding the files a student may open: the size cap, and the attachments
 * Canvas lists on a submission or a discussion. Shared by the text readers
 * and by get_raw_file. Uses no outside packages.
 */
import { CanvasClient, CanvasError } from "./canvas.ts";

type Json = Record<string, any>;

export const MAX_FILE_BYTES = 10_000_000;

/** A Canvas error that means "not for you" rather than a fault. */
export function refused(error: unknown): error is CanvasError {
	return error instanceof CanvasError && (error.status === 401 || error.status === 403 || error.status === 404);
}

export async function optional<T>(work: () => Promise<T>): Promise<{ value?: T; note?: string }> {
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

// ---- attachments on submissions, comments and discussion posts ----

export const ATTACHMENT_SOURCES = ["submission", "discussion"] as const;
export type AttachmentSource = (typeof ATTACHMENT_SOURCES)[number];

function walkEntries(entries: Json[] | undefined, visit: (e: Json) => void) {
	for (const e of entries ?? []) {
		visit(e);
		walkEntries(e.replies, visit);
	}
}

/** Every attachment Canvas lists on the item, so only those can be read. id and itemId must already be checked ids. */
export async function listedAttachments(client: CanvasClient, id: string, source: AttachmentSource, itemId: string): Promise<Json[]> {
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
