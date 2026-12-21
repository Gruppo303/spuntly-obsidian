/**
 * Spuntly notes with a tag → today's daily note, under a heading, each once.
 * No Obsidian imports; the vault and the date formatter are passed in.
 */
import { ApiNote, SpuntlyClient } from "./api";

export interface DailyNotesConfig {
	folder: string;
	/** Moment.js format; empty means YYYY-MM-DD. */
	format: string;
	/** Template path, with or without .md; empty for none. */
	template: string;
}

export interface DailyPort {
	exists(path: string): boolean;
	read(path: string): Promise<string>;
	/** Creates the file, and its folders when missing. */
	create(path: string, content: string): Promise<void>;
	process(path: string, fn: (data: string) => string): Promise<void>;
	/** Content of the template file, or null when it does not exist. */
	readTemplate(path: string): Promise<string | null>;
}

export type DateFormatter = (date: Date, format: string) => string;

export interface DailyImportSettings {
	importTagged: boolean;
	tagName: string;
	heading: string;
}

export interface DailyImportState {
	importedIds: string[];
}

const MAX_IMPORTED_IDS = 5000;

export function dailyNotePath(config: DailyNotesConfig, now: Date, format: DateFormatter): string {
	const fmt = config.format.trim() || "YYYY-MM-DD";
	const name = format(now, fmt);
	const folder = config.folder.trim().replace(/^\/+|\/+$/gu, "");
	const path = folder ? `${folder}/${name}` : name;
	return `${path.replace(/\/{2,}/gu, "/")}.md`;
}

/** Fills {{date}}, {{time}}, {{title}} and {{date:FORMAT}} like the core Daily notes plugin. */
export function applyTemplate(
	template: string,
	title: string,
	now: Date,
	format: DateFormatter,
	dateFormat: string,
): string {
	return template.replace(/\{\{\s*(date|time|title)\s*(?::(.*?))?\s*\}\}/giu, (_all, key: string, fmt: string | undefined) => {
		const k = key.toLowerCase();
		if (k === "title") return title;
		if (fmt && fmt.trim()) return format(now, fmt.trim());
		return k === "date" ? format(now, dateFormat || "YYYY-MM-DD") : format(now, "HH:mm");
	});
}

function headingLevel(line: string): number {
	const m = /^(#{1,6})\s/u.exec(line);
	return m ? (m[1] ?? "").length : 0;
}

/**
 * Inserts lines at the end of the section under `heading`; adds the heading
 * at the end of the file when missing. Keeps the file's line endings.
 */
export function insertUnderHeading(content: string, heading: string, newLines: string[]): string {
	if (newLines.length === 0) return content;
	const eol = content.includes("\r\n") ? "\r\n" : "\n";
	const lines = content.split(/\r?\n/u);
	const wanted = heading.trim();
	const level = headingLevel(wanted) || 2;
	const start = lines.findIndex((l) => l.trim() === wanted);
	if (start === -1) {
		while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
		const head = lines.length > 0 ? [...lines, ""] : [];
		return [...head, wanted, ...newLines, ""].join(eol);
	}
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		const lv = headingLevel(lines[i] ?? "");
		if (lv > 0 && lv <= level) {
			end = i;
			break;
		}
	}
	let insertAt = end;
	while (insertAt > start + 1 && (lines[insertAt - 1] ?? "").trim() === "") insertAt--;
	lines.splice(insertAt, 0, ...newLines);
	return lines.join(eol);
}

/** Markdown for one imported note. */
export function formatNote(note: ApiNote): string[] {
	const firstTextLine = note.text
		.split(/\r?\n/u)
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	const title = (note.title || firstTextLine || "Spuntly").replace(/\s+/gu, " ").trim();
	const out = [`- ${title} [↗](spuntly://note/${encodeURIComponent(note.id)})`];
	let body = note.text.split(/\r?\n/u);
	if (!note.title && body.length > 0) {
		const i = body.findIndex((l) => l.trim().length > 0);
		body = body.slice(i + 1);
	}
	while (body.length > 0 && (body[body.length - 1] ?? "").trim() === "") body.pop();
	while (body.length > 0 && (body[0] ?? "").trim() === "") body.shift();
	for (const l of body) out.push(l.trim() ? `\t${l.trimEnd()}` : "");
	return out;
}

export interface DailyImportResult {
	imported: number;
	path: string | null;
	/** The tag does not exist in Spuntly. */
	tagMissing: boolean;
}

export async function importTaggedNotes(opts: {
	client: SpuntlyClient;
	port: DailyPort;
	settings: DailyImportSettings;
	state: DailyImportState;
	config: DailyNotesConfig;
	format: DateFormatter;
	now: Date;
	/** Ids of notes the plugin created from tasks: never imported back. */
	ownNoteIds: Set<string>;
}): Promise<DailyImportResult> {
	const { client, port, settings, state, config, format, now } = opts;
	const result: DailyImportResult = { imported: 0, path: null, tagMissing: false };
	if (!settings.importTagged) return result;
	const tagName = settings.tagName.trim().replace(/^#/u, "").toLowerCase();
	if (!tagName) return result;

	const tags = await client.tags();
	const tag = tags.find((t) => t.name.trim().replace(/^#/u, "").toLowerCase() === tagName);
	if (!tag) {
		result.tagMissing = true;
		return result;
	}
	const already = new Set(state.importedIds);
	const notes = (await client.listAllNotes({ tagId: tag.id }))
		.filter((n) => !n.deleted && !already.has(n.id) && !opts.ownNoteIds.has(n.id))
		.sort((a, b) => a.createdAt - b.createdAt);
	if (notes.length === 0) return result;

	const path = dailyNotePath(config, now, format);
	result.path = path;
	if (!port.exists(path)) {
		let initial = "";
		if (config.template.trim()) {
			const tpl = await port.readTemplate(config.template.trim());
			if (tpl !== null) {
				const title = path.slice(path.lastIndexOf("/") + 1, -3);
				initial = applyTemplate(tpl, title, now, format, config.format.trim() || "YYYY-MM-DD");
			}
		}
		await port.create(path, initial);
	}
	const lines = notes.flatMap(formatNote);
	await port.process(path, (data) => insertUnderHeading(data, settings.heading.trim() || "## Spuntly", lines));
	state.importedIds = [...state.importedIds, ...notes.map((n) => n.id)].slice(-MAX_IMPORTED_IDS);
	result.imported = notes.length;
	return result;
}
