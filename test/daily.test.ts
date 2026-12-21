import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SpuntlyClient } from "../src/api";
import {
	DailyImportSettings,
	DailyImportState,
	DailyNotesConfig,
	applyTemplate,
	dailyNotePath,
	formatNote,
	importTaggedNotes,
	insertUnderHeading,
} from "../src/daily";
import type { FakeSpuntly } from "./fake-spuntly.mjs";
import { MemoryVault, startFake } from "./helpers";

// Minimal stand-in for moment().format() (Obsidian passes its own moment at runtime).
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (n: number) => String(n).padStart(2, "0");
const fmt = (d: Date, f: string) =>
	f.replace(/YYYY|MM|DD|dddd|HH|mm/gu, (tok) =>
		tok === "YYYY"
			? String(d.getFullYear())
			: tok === "MM"
				? pad(d.getMonth() + 1)
				: tok === "DD"
					? pad(d.getDate())
					: tok === "dddd"
						? (DAYS[d.getDay()] ?? "")
						: tok === "HH"
							? pad(d.getHours())
							: pad(d.getMinutes()),
	);
const DAY = new Date(2026, 11, 21, 10, 0);

describe("daily note path and template", () => {
	it("defaults: root, YYYY-MM-DD", () => {
		expect(dailyNotePath({ folder: "", format: "", template: "" }, DAY, fmt)).toBe("2026-12-21.md");
	});
	it("folder and nested format", () => {
		expect(dailyNotePath({ folder: "/Journal/", format: "YYYY/MM/DD dddd", template: "" }, DAY, fmt)).toBe(
			"Journal/2026/12/21 Monday.md",
		);
	});
	it("template variables like the core plugin", () => {
		const tpl = "# {{title}}\nDate: {{date}} / {{date:DD.MM.YYYY}} at {{time}}\n{{ date : dddd }}";
		expect(applyTemplate(tpl, "2026-12-21", DAY, fmt, "YYYY-MM-DD")).toBe(
			"# 2026-12-21\nDate: 2026-12-21 / 21.12.2026 at 10:00\nMonday",
		);
	});
});

describe("insertUnderHeading", () => {
	it("adds the heading at the end when missing", () => {
		expect(insertUnderHeading("# Day\n\nSome text\n\n", "## Spuntly", ["- a"])).toBe("# Day\n\nSome text\n\n## Spuntly\n- a\n");
	});
	it("empty file", () => {
		expect(insertUnderHeading("", "## Spuntly", ["- a"])).toBe("## Spuntly\n- a\n");
	});
	it("appends at the end of the existing section, before the next heading", () => {
		const doc = "# Day\n## Spuntly\n- old\n\n## Log\n- x\n";
		expect(insertUnderHeading(doc, "## Spuntly", ["- new"])).toBe("# Day\n## Spuntly\n- old\n- new\n\n## Log\n- x\n");
	});
	it("subheadings belong to the section", () => {
		const doc = "## Spuntly\n### sub\n- s\n# Top\n";
		expect(insertUnderHeading(doc, "## Spuntly", ["- n"])).toBe("## Spuntly\n### sub\n- s\n- n\n# Top\n");
	});
	it("keeps CRLF", () => {
		expect(insertUnderHeading("# Day\r\n## Spuntly\r\n- a\r\n", "## Spuntly", ["- b"])).toBe(
			"# Day\r\n## Spuntly\r\n- a\r\n- b\r\n",
		);
	});
});

describe("formatNote", () => {
	it("title + indented body + link", () => {
		const lines = formatNote({
			id: "n1",
			kind: "long",
			title: "Idea",
			text: "line one\n\nline two\n",
			urgent: false,
			done: false,
			listId: null,
			tagIds: [],
			dueAt: null,
			reminderAt: null,
			archived: false,
			deleted: false,
			createdAt: 1,
			updatedAt: 1,
		});
		expect(lines).toEqual(["- Idea [↗](spuntly://note/n1)", "\tline one", "", "\tline two"]);
	});
	it("no title: first text line becomes the bullet", () => {
		const lines = formatNote({
			id: "n2",
			kind: "quick",
			title: "",
			text: "Buy bread\nand milk",
			urgent: false,
			done: false,
			listId: null,
			tagIds: [],
			dueAt: null,
			reminderAt: null,
			archived: false,
			deleted: false,
			createdAt: 1,
			updatedAt: 1,
		});
		expect(lines).toEqual(["- Buy bread [↗](spuntly://note/n2)", "\tand milk"]);
	});
});

describe("importTaggedNotes against the fake API", () => {
	let fake: FakeSpuntly;
	let client: SpuntlyClient;
	let state: DailyImportState;
	const settings: DailyImportSettings = { importTagged: true, tagName: "obsidian", heading: "## Spuntly" };
	const config: DailyNotesConfig = { folder: "Daily", format: "YYYY-MM-DD", template: "Templates/Daily" };

	beforeEach(async () => {
		({ fake, client } = await startFake());
		state = { importedIds: [] };
	});
	afterEach(async () => {
		await fake.close();
	});

	const run = (vault: MemoryVault, own = new Set<string>(), s = settings) =>
		importTaggedNotes({ client, port: vault, settings: s, state, config, format: fmt, now: DAY, ownNoteIds: own });

	it("creates today's note from the template and adds tagged notes once", async () => {
		const tag = fake.addTag("Obsidian");
		const other = fake.addTag("work");
		fake.seedNote({ title: "First idea", text: "details", tagIds: [tag.id] });
		fake.seedNote({ title: "Not tagged", text: "" });
		fake.seedNote({ title: "Other tag", text: "", tagIds: [other.id] });
		const vault = new MemoryVault({ "Templates/Daily.md": "# {{title}}\n\n## Log\n" });

		const r = await run(vault);
		expect(r).toEqual({ imported: 1, path: "Daily/2026-12-21.md", tagMissing: false });
		expect(vault.get("Daily/2026-12-21.md")).toBe(
			`# 2026-12-21\n\n## Log\n\n## Spuntly\n- First idea [↗](spuntly://note/${[...fake.state.notes.keys()][0]})\n\tdetails\n`,
		);

		// again: nothing new
		const r2 = await run(vault);
		expect(r2.imported).toBe(0);

		// a new tagged note is appended under the same heading
		fake.seedNote({ title: "Second", text: "", tagIds: [tag.id] });
		await run(vault);
		const content = vault.get("Daily/2026-12-21.md");
		expect(content.match(/## Spuntly/g)).toHaveLength(1);
		expect(content).toContain("- Second [↗]");
		expect(content.indexOf("First idea")).toBeLessThan(content.indexOf("Second"));
	});

	it("uses GET /v1/tags and GET /v1/notes?tagId=", async () => {
		const tag = fake.addTag("obsidian");
		fake.seedNote({ title: "x", tagIds: [tag.id] });
		await run(new MemoryVault({}));
		const paths = fake.state.requests.map((q) => q.method + " " + q.path + q.query);
		expect(paths[0]).toBe("GET /v1/tags");
		expect(paths[1]).toMatch(new RegExp(`^GET /v1/notes\\?tagId=${tag.id}&limit=1000&offset=0$`));
	});

	it("tag missing, deleted notes and the plugin's own notes are skipped", async () => {
		const vault = new MemoryVault({});
		expect((await run(vault)).tagMissing).toBe(true);
		const tag = fake.addTag("#obsidian");
		const own = fake.seedNote({ title: "from a task", tagIds: [tag.id] });
		const gone = fake.seedNote({ title: "deleted", tagIds: [tag.id] });
		fake.userDelete(gone.id);
		const r = await run(vault, new Set([own.id]));
		expect(r.imported).toBe(0);
		expect(vault.files.size).toBe(0);
	});

	it("off → no requests", async () => {
		await run(new MemoryVault({}), new Set(), { ...settings, importTagged: false });
		expect(fake.state.requests).toHaveLength(0);
	});

	it("existing daily note: appended, not recreated", async () => {
		const tag = fake.addTag("obsidian");
		fake.seedNote({ title: "x", tagIds: [tag.id] });
		const vault = new MemoryVault({ "Daily/2026-12-21.md": "# My day\nwrote stuff" });
		await run(vault);
		expect(vault.get("Daily/2026-12-21.md")).toMatch(/^# My day\nwrote stuff\n\n## Spuntly\n- x \[↗\]/u);
	});
});
