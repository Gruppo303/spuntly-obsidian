import { describe, expect, it } from "vitest";
import {
	parseDateValue,
	parseTaskLine,
	parseTasks,
	parseTimeSetting,
	setTaskDone,
	taskSchedule,
} from "../src/parser";

const NINE = { h: 9, min: 0 };
const local = (y: number, m: number, d: number, h = 9, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime();

describe("parseTaskLine: what is a task", () => {
	it.each([
		["- [ ] Buy milk", "Buy milk", false],
		["* [ ] Buy milk", "Buy milk", false],
		["+ [ ] Buy milk", "Buy milk", false],
		["1. [ ] Buy milk", "Buy milk", false],
		["12) [ ] Buy milk", "Buy milk", false],
		["    - [ ] Indented subtask", "Indented subtask", false],
		["\t- [ ] Tab indented", "Tab indented", false],
		["> - [ ] In a quote", "In a quote", false],
		["> > - [ ] In a nested callout", "In a nested callout", false],
		["- [x] Done thing", "Done thing", true],
		["- [X] Done thing upper", "Done thing upper", true],
		["- [-] Cancelled thing", "Cancelled thing", true],
		["- [/] In progress", "In progress", false],
		["- [>] Forwarded", "Forwarded", false],
	])("%s", (line, title, done) => {
		const t = parseTaskLine(line);
		expect(t).not.toBeNull();
		expect(t?.title).toBe(title);
		expect(t?.done).toBe(done);
	});

	it.each([
		"- Buy milk",
		"- [] Buy milk",
		"-[ ] Buy milk",
		"- [ ]",
		"- [ ]   ",
		"Some text - [ ] not at start",
		"[ ] no bullet",
		"## Heading",
		"",
	])("not a task: %j", (line) => {
		expect(parseTaskLine(line)).toBeNull();
	});
});

describe("parseTaskLine: dates", () => {
	it("Tasks plugin due date", () => {
		const t = parseTaskLine("- [ ] Pay rent 📅 2026-12-24");
		expect(t?.title).toBe("Pay rent");
		expect(t?.due).toEqual({ y: 2026, m: 12, d: 24 });
		expect(t?.emojiFormat).toBe(true);
	});

	it("due emoji variants 📆 and 🗓️ (with variation selector)", () => {
		expect(parseTaskLine("- [ ] A 📆 2026-01-02")?.due).toEqual({ y: 2026, m: 1, d: 2 });
		expect(parseTaskLine("- [ ] B 🗓️ 2026-01-03")?.due).toEqual({ y: 2026, m: 1, d: 3 });
		expect(parseTaskLine("- [ ] C 🗓 2026-01-04")?.due).toEqual({ y: 2026, m: 1, d: 4 });
		expect(parseTaskLine("- [ ] D 📅️2026-01-05")?.due).toEqual({ y: 2026, m: 1, d: 5 });
	});

	it("scheduled ⏳ and ⌛, start 🛫 ignored", () => {
		const t = parseTaskLine("- [ ] Write report 🛫 2026-12-01 ⏳ 2026-12-10 📅 2026-12-15");
		expect(t?.title).toBe("Write report");
		expect(t?.scheduled).toEqual({ y: 2026, m: 12, d: 10 });
		expect(t?.due).toEqual({ y: 2026, m: 12, d: 15 });
		expect(parseTaskLine("- [ ] X ⌛ 2026-12-11")?.scheduled).toEqual({ y: 2026, m: 12, d: 11 });
		const s = parseTaskLine("- [ ] Only start 🛫 2026-12-01");
		expect(s?.due).toBeNull();
		expect(s?.scheduled).toBeNull();
		expect(s?.title).toBe("Only start");
	});

	it("strips all Tasks metadata from the title", () => {
		const t = parseTaskLine(
			"- [ ] Call the dentist ⏫ 🔁 every week on Monday ➕ 2026-11-01 🆔 abc123 ⛔ xyz,def 📅 2026-12-21 ^call-1",
		);
		expect(t?.title).toBe("Call the dentist");
		expect(t?.blockId).toBe("call-1");
		expect(t?.due).toEqual({ y: 2026, m: 12, d: 21 });
	});

	it("keeps tags and links in the title", () => {
		const t = parseTaskLine("- [ ] Review [[Project X]] with #work 📅 2026-12-21");
		expect(t?.title).toBe("Review [[Project X]] with #work");
	});

	it("⏰ time", () => {
		const t = parseTaskLine("- [ ] Standup 📅 2026-12-22 ⏰ 10:30");
		expect(t?.time).toEqual({ h: 10, min: 30 });
		expect(t?.title).toBe("Standup");
		expect(taskSchedule(t!, NINE).reminderAt).toBe(local(2026, 12, 22, 10, 30));
	});

	it("⏰ with date and time (obsidian-reminder Tasks format)", () => {
		const t = parseTaskLine("- [ ] Pick up parcel ⏰ 2026-12-23 18:05 📅 2026-12-24");
		expect(t?.reminder).toEqual({ y: 2026, m: 12, d: 23, h: 18, min: 5 });
		const s = taskSchedule(t!, NINE);
		expect(s.reminderAt).toBe(local(2026, 12, 23, 18, 5));
		expect(s.dueAt).toBe(local(2026, 12, 24, 9, 0));
	});

	it("obsidian-reminder (@date time)", () => {
		const t = parseTaskLine("- [ ] Send invoice (@2026-12-22 14:15)");
		expect(t?.title).toBe("Send invoice");
		expect(t?.reminder).toEqual({ y: 2026, m: 12, d: 22, h: 14, min: 15 });
		expect(taskSchedule(t!, NINE)).toEqual({
			dueAt: local(2026, 12, 22, 14, 15),
			reminderAt: local(2026, 12, 22, 14, 15),
			day: "2026-12-22",
		});
	});

	it("obsidian-reminder (@date) without time uses the default time", () => {
		const t = parseTaskLine("- [ ] Water plants (@2026-12-22)");
		expect(taskSchedule(t!, { h: 8, min: 15 }).reminderAt).toBe(local(2026, 12, 22, 8, 15));
	});

	it("12-hour times", () => {
		expect(parseTaskLine("- [ ] A (@2026-12-22 2:15 PM)")?.reminder).toEqual({ y: 2026, m: 12, d: 22, h: 14, min: 15 });
		expect(parseTaskLine("- [ ] B (@2026-12-22 12:00am)")?.reminder).toEqual({ y: 2026, m: 12, d: 22, h: 0, min: 0 });
		expect(parseTaskLine("- [ ] C 📅 2026-12-22 ⏰ 7:05 a.m.")?.time).toEqual({ h: 7, min: 5 });
	});

	it("Kanban format @{date} @@{time}", () => {
		const t = parseTaskLine("- [ ] Ship it @{2026-12-30} @@{16:45}");
		expect(t?.title).toBe("Ship it");
		expect(taskSchedule(t!, NINE).reminderAt).toBe(local(2026, 12, 30, 16, 45));
	});

	it("an email address is not a Kanban date", () => {
		const t = parseTaskLine("- [ ] Write to a@{2026-12-30}");
		expect(t?.reminder).toBeNull();
	});

	it("Dataview inline fields", () => {
		const t = parseTaskLine("- [ ] Renew passport [due:: 2027-01-15] [scheduled:: 2027-01-10]");
		expect(t?.title).toBe("Renew passport");
		expect(t?.due).toEqual({ y: 2027, m: 1, d: 15 });
		expect(t?.scheduled).toEqual({ y: 2027, m: 1, d: 10 });
		expect(t?.dataviewFormat).toBe(true);
		expect(taskSchedule(t!, NINE).reminderAt).toBe(local(2027, 1, 10));
		expect(taskSchedule(t!, NINE).dueAt).toBe(local(2027, 1, 15));
	});

	it("Dataview with parentheses, spaces, case and time", () => {
		const t = parseTaskLine("- [ ] Meeting (Due::  2027-01-15T15:30 ) [priority:: high] [project:: Alpha]");
		expect(t?.due).toEqual({ y: 2027, m: 1, d: 15, h: 15, min: 30 });
		expect(t?.title).toBe("Meeting [project:: Alpha]");
	});

	it("todo.txt due:", () => {
		const t = parseTaskLine("- [ ] File taxes due:2027-04-30 +home");
		expect(t?.due).toEqual({ y: 2027, m: 4, d: 30 });
		expect(t?.title).toBe("File taxes +home");
	});

	it("invalid dates are ignored", () => {
		expect(parseTaskLine("- [ ] Bad 📅 2026-02-30")?.due).toBeNull();
		expect(parseTaskLine("- [ ] Bad 📅 2026-13-01")?.due).toBeNull();
		expect(parseTaskLine("- [ ] Bad (@2026-12-22 25:00)")?.reminder).toEqual({ y: 2026, m: 12, d: 22 });
	});

	it("first date wins when repeated", () => {
		expect(parseTaskLine("- [ ] Twice 📅 2026-12-01 📅 2026-12-02")?.due).toEqual({ y: 2026, m: 12, d: 1 });
	});

	it("block id", () => {
		const t = parseTaskLine("- [ ] Thing 📅 2026-12-21 ^abc-123  ");
		expect(t?.blockId).toBe("abc-123");
		expect(t?.title).toBe("Thing");
		expect(parseTaskLine("- [ ] Price is 5^2")?.blockId).toBeNull();
	});

	it("CRLF lines", () => {
		const t = parseTaskLine("- [ ] Windows line 📅 2026-12-21\r");
		expect(t?.title).toBe("Windows line");
		expect(t?.raw.endsWith("\r")).toBe(false);
	});

	it("statusIndex points at the char in the brackets", () => {
		for (const line of ["- [ ] a", "  * [ ] a", "> 1. [x] a", "10) [ ] a"]) {
			const t = parseTaskLine(line)!;
			expect(line[t.statusIndex - 1]).toBe("[");
			expect(line[t.statusIndex + 1]).toBe("]");
		}
	});
});

describe("taskSchedule", () => {
	it("no date → nulls", () => {
		expect(taskSchedule(parseTaskLine("- [ ] No date")!, NINE)).toEqual({ dueAt: null, reminderAt: null, day: null });
	});
	it("due only, default time", () => {
		expect(taskSchedule(parseTaskLine("- [ ] X 📅 2026-12-24")!, NINE)).toEqual({
			dueAt: local(2026, 12, 24),
			reminderAt: local(2026, 12, 24),
			day: "2026-12-24",
		});
	});
	it("scheduled + due: reminder on scheduled, due on due", () => {
		const s = taskSchedule(parseTaskLine("- [ ] X ⏳ 2026-12-20 📅 2026-12-24 ⏰ 07:45")!, NINE);
		expect(s.reminderAt).toBe(local(2026, 12, 20, 7, 45));
		expect(s.dueAt).toBe(local(2026, 12, 24, 7, 45));
	});
});

describe("parseTasks", () => {
	it("skips front matter and code blocks, handles CRLF, keeps line numbers", () => {
		const doc = [
			"---",
			"tags: [x]",
			"- [ ] not a task in front matter 📅 2026-12-21",
			"---",
			"# Title",
			"- [ ] First 📅 2026-12-21",
			"```",
			"- [ ] in code 📅 2026-12-21",
			"```",
			"~~~md",
			"- [ ] in tilde code",
			"~~~",
			"- [x] Second ✅ 2026-12-20",
			"> [!todo]",
			"> - [ ] In callout ⏳ 2026-12-22",
		].join("\r\n");
		const tasks = parseTasks(doc);
		expect(tasks.map((t) => [t.line, t.title])).toEqual([
			[5, "First"],
			[12, "Second"],
			[14, "In callout"],
		]);
	});

	it("a lone --- at the top without closing is not front matter", () => {
		expect(parseTasks("---\n- [ ] a 📅 2026-12-21").map((t) => t.title)).toEqual(["a"]);
	});
});

describe("setTaskDone", () => {
	it("checks a plain task", () => {
		const line = "- [ ] Plain";
		expect(setTaskDone(line, 3, true, "2026-12-21")).toBe("- [x] Plain");
	});
	it("adds ✅ date for Tasks format, before the block id", () => {
		const line = "- [ ] Pay 📅 2026-12-24 ^pay";
		expect(setTaskDone(line, 3, true, "2026-12-21")).toBe("- [x] Pay 📅 2026-12-24 ✅ 2026-12-21 ^pay");
	});
	it("adds [completion::] for Dataview format", () => {
		expect(setTaskDone("- [ ] Pay [due:: 2026-12-24]", 3, true, "2026-12-21")).toBe(
			"- [x] Pay [due:: 2026-12-24] [completion:: 2026-12-21]",
		);
	});
	it("unchecks and removes the done date", () => {
		expect(setTaskDone("- [x] Pay 📅 2026-12-24 ✅ 2026-12-21", 3, false, "2026-12-22")).toBe("- [ ] Pay 📅 2026-12-24");
	});
	it("keeps CR", () => {
		expect(setTaskDone("- [ ] A\r", 3, true, "2026-12-21")).toBe("- [x] A\r");
	});
	it("refuses a wrong index", () => {
		expect(setTaskDone("- [ ] A", 1, true, "2026-12-21")).toBe("- [ ] A");
	});
});

describe("small helpers", () => {
	it("parseDateValue", () => {
		expect(parseDateValue("2026-12-21")).toEqual({ y: 2026, m: 12, d: 21 });
		expect(parseDateValue("2026-12-21 08:05")).toEqual({ y: 2026, m: 12, d: 21, h: 8, min: 5 });
		expect(parseDateValue("2026-12-21T08:05:00")).toEqual({ y: 2026, m: 12, d: 21, h: 8, min: 5 });
		expect(parseDateValue("tomorrow")).toBeNull();
	});
	it("parseTimeSetting", () => {
		expect(parseTimeSetting("07:30")).toEqual({ h: 7, min: 30 });
		expect(parseTimeSetting("7.30")).toEqual({ h: 7, min: 30 });
		expect(parseTimeSetting("nonsense")).toEqual({ h: 9, min: 0 });
		expect(parseTimeSetting("24:00")).toEqual({ h: 9, min: 0 });
	});
});
