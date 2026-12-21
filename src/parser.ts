/**
 * Parsing of Markdown task lines. Pure functions, no Obsidian imports, so they
 * can be tested without the app.
 */

export interface DateParts {
	y: number;
	m: number;
	d: number;
	/** Hour and minute, when the date came with a time. */
	h?: number;
	min?: number;
}

export interface TimeParts {
	h: number;
	min: number;
}

export interface ParsedTask {
	/** 0-based line number in the file. */
	line: number;
	/** The line as found, without a trailing CR. */
	raw: string;
	/** Index in `raw` of the character between the brackets. */
	statusIndex: number;
	statusChar: string;
	done: boolean;
	/** Task text without dates, times, Tasks/Dataview metadata and block id. */
	title: string;
	blockId: string | null;
	due: DateParts | null;
	scheduled: DateParts | null;
	/** Date from a reminder marker: `(@...)`, `@{...}` or `⏰ date`. */
	reminder: DateParts | null;
	/** A time given on its own: `⏰ 10:30` or `@@{10:30}`. */
	time: TimeParts | null;
	/** The line uses the Tasks plugin emoji format. */
	emojiFormat: boolean;
	/** The line uses Dataview inline fields for dates. */
	dataviewFormat: boolean;
}

export interface TaskSchedule {
	dueAt: number | null;
	reminderAt: number | null;
	/** Local calendar day of the reminder, as YYYY-MM-DD. */
	day: string | null;
}

const VS = "\\uFE0F?"; // optional emoji variation selector
const DATE = "(\\d{4})-(\\d{1,2})-(\\d{1,2})";
const TIME = "(\\d{1,2})[:.](\\d{2})(?:\\s*([AaPp])\\.?[Mm]\\.?)?";

const TASK_RE = /^((?:\s*>)*\s*)([-*+]|\d+[.)])\s+\[(.)\]\s+(\S.*)$/u;

const DUE_EMOJI_RE = new RegExp(`(?:📅|📆|🗓)${VS}\\s*${DATE}`, "gu");
const SCHEDULED_EMOJI_RE = new RegExp(`(?:⏳|⌛)${VS}\\s*${DATE}`, "gu");
const OTHER_DATE_EMOJI_RE = new RegExp(`(?:🛫|✅|➕|❌)${VS}\\s*${DATE}`, "gu");
const ALARM_RE = new RegExp(`⏰${VS}\\s*(?:${DATE}(?:[ T]+${TIME})?|${TIME})`, "gu");
const REMINDER_PAREN_RE = new RegExp(`\\(@${DATE}(?:[ T]+${TIME})?\\)`, "gu");
const KANBAN_DATE_RE = new RegExp(`(^|[^@\\w])@\\{${DATE}\\}`, "gu");
const KANBAN_TIME_RE = new RegExp(`@@\\{${TIME}\\}`, "gu");
const TODOTXT_DUE_RE = new RegExp(`(?:^|\\s)due:${DATE}(?=\\s|$)`, "gu");
const DATAVIEW_RE = /[[(]([A-Za-z][\w-]*)::\s*([^\])]*?)\s*[\])]/gu;
const RECURRENCE_RE = /🔁\uFE0F?[^📅📆🗓⏳⌛🛫✅➕❌⏫🔼🔽⏬🔺🆔⛔⏰🏁^]*/gu;
const PRIORITY_RE = /(?:⏫|🔼|🔽|⏬|🔺)\uFE0F?/gu;
const ID_RE = /(?:🆔|⛔|🏁)\uFE0F?\s*[\w,-]*/gu;
const BLOCK_ID_RE = /\s\^([A-Za-z0-9-]+)\s*$/u;

const DATAVIEW_STRIP_KEYS = new Set([
	"due",
	"scheduled",
	"start",
	"created",
	"completion",
	"cancelled",
	"priority",
	"repeat",
	"id",
	"dependson",
	"oncompletion",
	"reminder",
	"remind",
]);

const DONE_CHARS = new Set(["x", "X", "-"]);

function validDate(y: number, m: number, d: number): boolean {
	if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1970 || y > 9999) return false;
	const dt = new Date(y, m - 1, d);
	return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function toTime(hs: string | undefined, ms: string | undefined, ampm: string | undefined): TimeParts | null {
	if (hs === undefined || ms === undefined) return null;
	let h = Number(hs);
	const min = Number(ms);
	if (ampm) {
		if (h < 1 || h > 12) return null;
		const pm = ampm.toLowerCase() === "p";
		if (pm && h < 12) h += 12;
		if (!pm && h === 12) h = 0;
	}
	if (!Number.isInteger(h) || h < 0 || h > 23 || min < 0 || min > 59) return null;
	return { h, min };
}

function toDate(
	ys: string | undefined,
	ms: string | undefined,
	ds: string | undefined,
	time: TimeParts | null = null,
): DateParts | null {
	if (ys === undefined || ms === undefined || ds === undefined) return null;
	const y = Number(ys);
	const m = Number(ms);
	const d = Number(ds);
	if (!validDate(y, m, d)) return null;
	const out: DateParts = { y, m, d };
	if (time) {
		out.h = time.h;
		out.min = time.min;
	}
	return out;
}

/** Parses "YYYY-MM-DD", "YYYY-MM-DD HH:MM" or "YYYY-MM-DDTHH:MM[:SS]". */
export function parseDateValue(value: string): DateParts | null {
	const re = new RegExp(`^\\s*${DATE}(?:[ T]+${TIME}(?::\\d{2}(?:\\.\\d+)?)?)?\\s*$`, "u");
	const m = re.exec(value);
	if (!m) return null;
	return toDate(m[1], m[2], m[3], toTime(m[4], m[5], m[6]));
}

/** Parses one line; returns null when it is not a task. */
export function parseTaskLine(rawLine: string, lineNo = 0): ParsedTask | null {
	const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
	const m = TASK_RE.exec(line);
	if (!m) return null;
	const prefix = m[1] ?? "";
	const marker = m[2] ?? "-";
	const statusChar = m[3] ?? " ";
	let body = m[4] ?? "";
	// index of the status char: prefix + marker + spaces + "["
	const afterMarker = line.indexOf("[", prefix.length + marker.length);
	const statusIndex = afterMarker + 1;

	let due: DateParts | null = null;
	let scheduled: DateParts | null = null;
	let reminder: DateParts | null = null;
	let time: TimeParts | null = null;
	let emojiFormat = false;
	let dataviewFormat = false;

	let blockId: string | null = null;
	const b = BLOCK_ID_RE.exec(body);
	if (b) {
		blockId = b[1] ?? null;
		body = body.slice(0, b.index);
	}

	body = body.replace(DUE_EMOJI_RE, (_all, y: string, mo: string, d: string) => {
		emojiFormat = true;
		due ??= toDate(y, mo, d);
		return " ";
	});
	body = body.replace(SCHEDULED_EMOJI_RE, (_all, y: string, mo: string, d: string) => {
		emojiFormat = true;
		scheduled ??= toDate(y, mo, d);
		return " ";
	});
	body = body.replace(OTHER_DATE_EMOJI_RE, () => {
		emojiFormat = true;
		return " ";
	});
	body = body.replace(
		ALARM_RE,
		(
			_all,
			y: string | undefined,
			mo: string | undefined,
			d: string | undefined,
			h1: string | undefined,
			m1: string | undefined,
			ap1: string | undefined,
			h2: string | undefined,
			m2: string | undefined,
			ap2: string | undefined,
		) => {
			emojiFormat = true;
			if (y !== undefined) {
				reminder ??= toDate(y, mo, d, toTime(h1, m1, ap1));
			} else {
				time ??= toTime(h2, m2, ap2);
			}
			return " ";
		},
	);
	body = body.replace(
		REMINDER_PAREN_RE,
		(_all, y: string, mo: string, d: string, h: string | undefined, mi: string | undefined, ap: string | undefined) => {
			reminder ??= toDate(y, mo, d, toTime(h, mi, ap));
			return " ";
		},
	);
	body = body.replace(KANBAN_DATE_RE, (_all, pre: string, y: string, mo: string, d: string) => {
		reminder ??= toDate(y, mo, d);
		return `${pre} `;
	});
	body = body.replace(KANBAN_TIME_RE, (_all, h: string, mi: string, ap: string | undefined) => {
		time ??= toTime(h, mi, ap);
		return " ";
	});
	body = body.replace(TODOTXT_DUE_RE, (_all, y: string, mo: string, d: string) => {
		due ??= toDate(y, mo, d);
		return " ";
	});
	body = body.replace(DATAVIEW_RE, (all: string, key: string, value: string) => {
		const k = key.toLowerCase();
		if (!DATAVIEW_STRIP_KEYS.has(k)) return all;
		if (k === "due") {
			dataviewFormat = true;
			due ??= parseDateValue(value);
		} else if (k === "scheduled") {
			dataviewFormat = true;
			scheduled ??= parseDateValue(value);
		} else if (k === "reminder" || k === "remind") {
			dataviewFormat = true;
			reminder ??= parseDateValue(value);
		}
		return " ";
	});
	body = body.replace(RECURRENCE_RE, " ").replace(PRIORITY_RE, " ").replace(ID_RE, " ");

	const title = body.replace(/\s+/gu, " ").trim();
	if (!title && !due && !scheduled && !reminder) return null;

	return {
		line: lineNo,
		raw: line,
		statusIndex,
		statusChar,
		done: DONE_CHARS.has(statusChar),
		title: title || (m[4] ?? "").trim(),
		blockId,
		due,
		scheduled,
		reminder,
		time,
		emojiFormat,
		dataviewFormat,
	};
}

/** All tasks in a Markdown document. Skips front matter and fenced code blocks. */
export function parseTasks(content: string): ParsedTask[] {
	const lines = content.split("\n");
	const out: ParsedTask[] = [];
	let fence: string | null = null;
	let i = 0;
	if ((lines[0] ?? "").replace(/\r$/u, "") === "---") {
		for (i = 1; i < lines.length; i++) {
			const l = (lines[i] ?? "").replace(/\r$/u, "");
			if (l === "---" || l === "...") {
				i++;
				break;
			}
		}
		if (i >= lines.length) i = 0; // no closing fence: not front matter
	}
	for (; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const fm = /^\s*(?:>\s*)*(`{3,}|~{3,})/u.exec(line);
		if (fm) {
			const tick = fm[1] ?? "";
			if (fence === null) fence = tick;
			else if (tick[0] === fence[0] && tick.length >= fence.length) fence = null;
			continue;
		}
		if (fence !== null) continue;
		const t = parseTaskLine(line, i);
		if (t) out.push(t);
	}
	return out;
}

export function parseTimeSetting(value: string): TimeParts {
	const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/u.exec(value);
	const t = m ? toTime(m[1], m[2], undefined) : null;
	return t ?? { h: 9, min: 0 };
}

function at(date: DateParts, fallback: TimeParts): number {
	const h = date.h ?? fallback.h;
	const min = date.min ?? fallback.min;
	return new Date(date.y, date.m - 1, date.d, h, min, 0, 0).getTime();
}

export function dayKey(date: DateParts): string {
	return `${date.y}-${String(date.m).padStart(2, "0")}-${String(date.d).padStart(2, "0")}`;
}

/**
 * When the reminder rings and when the task is due, in local time.
 * Reminder date: reminder marker, else scheduled, else due.
 * Time: the date's own time, else a lone ⏰ time, else the default time.
 */
export function taskSchedule(task: ParsedTask, defaultTime: TimeParts): TaskSchedule {
	const remindDate = task.reminder ?? task.scheduled ?? task.due;
	if (!remindDate) return { dueAt: null, reminderAt: null, day: null };
	const fallback = task.time ?? defaultTime;
	const dueDate = task.due ?? remindDate;
	return {
		dueAt: at(dueDate, fallback),
		reminderAt: at(remindDate, fallback),
		day: dayKey(remindDate),
	};
}

export function hasDate(task: ParsedTask): boolean {
	return task.due !== null || task.scheduled !== null || task.reminder !== null;
}

export function normalizeText(text: string): string {
	return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

/**
 * Returns the line with the task checked or unchecked. When checking a task
 * written in the Tasks plugin format, a done date is added the way Tasks does.
 */
export function setTaskDone(line: string, statusIndex: number, done: boolean, today: string): string {
	const cr = line.endsWith("\r") ? "\r" : "";
	let l = cr ? line.slice(0, -1) : line;
	if (l[statusIndex - 1] !== "[" || l[statusIndex + 1] !== "]") return line;
	l = l.slice(0, statusIndex) + (done ? "x" : " ") + l.slice(statusIndex + 1);
	const parsed = parseTaskLine(l);
	if (done && parsed?.emojiFormat && !/✅\uFE0F?\s*\d{4}-/u.test(l)) {
		l = insertBeforeBlockId(l, `✅ ${today}`);
	} else if (done && parsed?.dataviewFormat && !/[[(]completion::/u.test(l)) {
		l = insertBeforeBlockId(l, `[completion:: ${today}]`);
	} else if (!done) {
		l = l
			.replace(/\s*✅\uFE0F?\s*\d{4}-\d{1,2}-\d{1,2}/u, "")
			.replace(/\s*[[(]completion::[^\])]*[\])]/u, "");
	}
	return l + cr;
}

function insertBeforeBlockId(line: string, addition: string): string {
	const b = BLOCK_ID_RE.exec(line);
	if (b) return `${line.slice(0, b.index).trimEnd()} ${addition}${line.slice(b.index)}`;
	return `${line.trimEnd()} ${addition}`;
}
