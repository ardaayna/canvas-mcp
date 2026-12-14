/**
 * Turns a downloaded course file into plain text where that is practical.
 * Plain text and HTML are decoded here. Word (.docx) and PowerPoint (.pptx)
 * are unzipped here with fflate. PDF and Excel go to Cloudflare's Markdown
 * Conversion (the AI binding) when it is set up. Anything else comes back as
 * "not readable" so the caller can still show the file's details.
 */
import { unzipSync } from "fflate";
import { htmlToText } from "./queries.ts";

/** The one method of the Workers AI binding this connector uses. */
export interface MarkdownConverter {
	toMarkdown(file: { name: string; blob: Blob }, options?: unknown): Promise<unknown>;
}

export type Extracted = { ok: true; text: string; via: string } | { ok: false; reason: string };

const MAX_UNZIPPED = 30_000_000;
const OOXML = {
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const TEXT_EXTENSIONS = new Set([
	"txt", "md", "markdown", "csv", "tsv", "json", "xml", "yaml", "yml", "log", "tex", "rtf",
	"py", "java", "c", "h", "cpp", "hpp", "cc", "cs", "js", "mjs", "ts", "go", "rs", "rb", "php", "sql", "sh", "r", "m", "kt", "swift", "scala", "ipynb",
]);

function extension(name: string): string {
	const match = /\.([A-Za-z0-9]+)$/.exec(name);
	return match ? match[1].toLowerCase() : "";
}

export function kindOf(name: string, contentType: string): "text" | "html" | "docx" | "pptx" | "pdf" | "xlsx" | "other" {
	const ext = extension(name);
	const type = contentType.toLowerCase();
	if (ext === "html" || ext === "htm" || type === "text/html") return "html";
	if (ext === "docx" || type === OOXML.docx) return "docx";
	if (ext === "pptx" || type === OOXML.pptx) return "pptx";
	if (ext === "xlsx" || type === OOXML.xlsx) return "xlsx";
	if (ext === "pdf" || type === "application/pdf") return "pdf";
	if (TEXT_EXTENSIONS.has(ext) || type.startsWith("text/") || type === "application/json" || type === "application/xml") return "text";
	return "other";
}

function decodeXml(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => safeChar(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, n) => safeChar(parseInt(n, 16)))
		.replace(/&amp;/g, "&");
}

function safeChar(code: number): string {
	return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

/** Text runs inside one XML part, one line per paragraph. */
function ooxmlText(xml: string, paragraphTag: string, textTag: string): string {
	const paragraphs = xml.split(new RegExp(`<\\/${paragraphTag}>`));
	const lines: string[] = [];
	const runs = new RegExp(`<${textTag}(?:\\s[^>]*)?>([^<]*)<\\/${textTag}>`, "g");
	for (const paragraph of paragraphs) {
		let line = "";
		for (const match of paragraph.matchAll(runs)) line += decodeXml(match[1]);
		if (line.trim()) lines.push(line);
	}
	return lines.join("\n");
}

function unzipParts(bytes: Uint8Array, keep: (name: string) => boolean): Record<string, Uint8Array> {
	let budget = MAX_UNZIPPED;
	return unzipSync(bytes, {
		filter: (file) => {
			if (!keep(file.name)) return false;
			budget -= file.originalSize;
			if (budget < 0) throw new Error("unzipped too large");
			return true;
		},
	});
}

function docxText(bytes: Uint8Array): string {
	const parts = unzipParts(bytes, (name) => name === "word/document.xml");
	const xml = parts["word/document.xml"];
	if (!xml) throw new Error("no document body");
	return ooxmlText(new TextDecoder().decode(xml), "w:p", "w:t");
}

function pptxText(bytes: Uint8Array): string {
	const slide = /^ppt\/slides\/slide(\d+)\.xml$/;
	const parts = unzipParts(bytes, (name) => slide.test(name));
	const names = Object.keys(parts).sort((a, b) => Number(slide.exec(a)![1]) - Number(slide.exec(b)![1]));
	return names
		.map((name) => `Slide ${slide.exec(name)![1]}\n${ooxmlText(new TextDecoder().decode(parts[name]), "a:p", "a:t")}`)
		.join("\n\n");
}

async function convert(converter: MarkdownConverter, name: string, bytes: Uint8Array, contentType: string): Promise<string> {
	const result = (await converter.toMarkdown(
		{ name, blob: new Blob([bytes.slice().buffer as ArrayBuffer], { type: contentType || "application/octet-stream" }) },
		{ conversionOptions: { output: { format: "text" }, pdf: { metadata: false, images: { convert: false } } } },
	)) as { format?: string; data?: string; error?: string };
	if (!result || result.format === "error" || typeof result.data !== "string") throw new Error(result?.error ?? "conversion failed");
	return result.data;
}

export async function extractText(
	name: string,
	contentType: string,
	bytes: Uint8Array,
	converter?: MarkdownConverter,
): Promise<Extracted> {
	const kind = kindOf(name, contentType);
	try {
		switch (kind) {
			case "text":
				return { ok: true, text: new TextDecoder().decode(bytes), via: "text" };
			case "html":
				return { ok: true, text: htmlToText(new TextDecoder().decode(bytes), Number.MAX_SAFE_INTEGER), via: "html" };
			case "docx":
				return { ok: true, text: docxText(bytes), via: "docx" };
			case "pptx":
				return { ok: true, text: pptxText(bytes), via: "pptx" };
			case "pdf":
			case "xlsx":
				if (!converter) {
					return {
						ok: false,
						reason: `Reading ${kind.toUpperCase()} files needs the Workers AI binding ("ai" in wrangler.jsonc), which is not set up on this Worker.`,
					};
				}
				return { ok: true, text: await convert(converter, name, bytes, contentType), via: "markdown-conversion" };
			default:
				return { ok: false, reason: "This kind of file can't be read as text. Its details are listed instead." };
		}
	} catch (error) {
		console.error(JSON.stringify({ event: "extract_error", kind, error: String(error).slice(0, 200) }));
		return { ok: false, reason: `The ${kind} file could not be read as text.` };
	}
}
