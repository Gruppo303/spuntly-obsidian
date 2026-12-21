import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SpuntlyClient } from "../src/api";
import {
	SyncState,
	TaskSync,
	TaskSyncSettings,
	emptySyncState,
	inScope,
	obsidianLink,
	renameInMappings,
} from "../src/sync";
import type { FakeSpuntly } from "./fake-spuntly.mjs";
import { MemoryVault, liveNotes, startFake } from "./helpers";

const NOW = new Date(2026, 11, 21, 12, 0).getTime();
const local = (y: number, m: number, d: number, h = 9, min = 0) => new Date(y, m - 1, d, h, min).getTime();

const baseSettings: TaskSyncSettings = {
	syncTasks: true,
	defaultTime: "09:00",
	listName: "Obsidian",
	includeFolders: "",
	excludeFolders: "",
	ignorePast: true,
};

let fake: FakeSpuntly;
let client: SpuntlyClient;
let state: SyncState;
let settings: TaskSyncSettings;
let clock: number;

function engine(vault: MemoryVault): TaskSync {
	return new TaskSync(client, vault, () => settings, state, () => clock);
}

beforeEach(async () => {
	({ fake, client } = await startFake());
	state = emptySyncState();
	settings = { ...baseSettings };
	clock = NOW;
});

afterEach(async () => {
	await fake.close();
});

describe("create and dedupe", () => {
	it("creates one note per dated open task, in a new «Obsidian» list", async () => {
		const vault = new MemoryVault({
			"Projects/Home.md": [
				"# Home",
				"- [ ] Pay rent 📅 2026-12-24",
				"- [ ] Call plumber (@2026-12-22 14:30)",
				"- [ ] No date here",
				"- [x] Already done 📅 2026-12-23",
				"- [ ] Old task 📅 2026-12-01",
			].join("\n"),
		});
		const report = await engine(vault).run();
		expect(report.created).toBe(2);
		const notes = liveNotes(fake);
		expect(notes.map((n) => n.title).sort()).toEqual(["Call plumber", "Pay rent"]);
		expect(fake.state.lists.map((l) => l.name)).toEqual(["Obsidian"]);
		const listId = fake.state.lists[0]!.id;
		const rent = notes.find((n) => n.title === "Pay rent")!;
		expect(rent.listId).toBe(listId);
		expect(rent.kind).toBe("quick");
		expect(rent.dueAt).toBe(local(2026, 12, 24));
		expect(rent.reminderAt).toBe(local(2026, 12, 24));
		expect(rent.text).toBe(`Projects/Home.md\n${obsidianLink("My Vault", "Projects/Home.md")}`);
		expect(rent.text).toContain("obsidian://open?vault=My%20Vault&file=Projects%2FHome.md");
		const plumber = notes.find((n) => n.title === "Call plumber")!;
		expect(plumber.reminderAt).toBe(local(2026, 12, 22, 14, 30));
	});

	it("a second run creates nothing (no duplicates)", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] One 📅 2026-12-24\n- [ ] Two 📅 2026-12-25" });
		await engine(vault).run();
		const r2 = await engine(vault).run();
		const r3 = await engine(vault).run();
		expect(r2).toEqual({ created: 0, updated: 0, trashed: 0, checkedInVault: 0 });
		expect(r3.created).toBe(0);
		expect(liveNotes(fake)).toHaveLength(2);
	});

	it("plugin data lost → existing notes are adopted, not duplicated", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] One 📅 2026-12-24\n- [ ] One 📅 2026-12-24\n- [ ] Two 📅 2026-12-25" });
		await engine(vault).run();
		state = emptySyncState();
		vault.files.set("a.md", "- [ ] One 📅 2026-12-24\n- [ ] One 📅 2026-12-24\n- [ ] Two 📅 2026-12-26");
		const r = await engine(vault).run();
		expect(r.created).toBe(0);
		expect(r.updated).toBe(1); // Two: new date
		expect(liveNotes(fake)).toHaveLength(3);
		expect(new Set(Object.values(state.mappings).map((m) => m.noteId)).size).toBe(3);
	});

	it("a note with the same title written by the user elsewhere is not adopted", async () => {
		fake.seedNote({ title: "One", text: "my text" });
		const vault = new MemoryVault({ "a.md": "- [ ] One 📅 2026-12-24" });
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(2);
	});

	it("two identical task lines in one file are two notes", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Stretch 📅 2026-12-24\n- [ ] Stretch 📅 2026-12-24" });
		await engine(vault).run();
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(2);
	});

	it("reuses an existing list with the same name, any case", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] One 📅 2026-12-24" });
		fake.state.lists.push({ id: "lx", name: "obsidian", color: "red" });
		await engine(vault).run();
		expect(fake.state.lists).toHaveLength(1);
		expect(liveNotes(fake)[0]!.listId).toBe("lx");
	});

	it("uses the list chosen in settings", async () => {
		settings.listName = "Work";
		const vault = new MemoryVault({ "a.md": "- [ ] One 📅 2026-12-24" });
		await engine(vault).run();
		expect(fake.state.lists.map((l) => l.name)).toEqual(["Work"]);
	});

	it("ignorePast off: past tasks are sent too", async () => {
		settings.ignorePast = false;
		const vault = new MemoryVault({ "a.md": "- [ ] Old task 📅 2026-12-01\n- [ ] Today earlier 📅 2026-12-21 ⏰ 08:00" });
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(2);
	});

	it("ignorePast on: today counts even when the time has passed", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Today earlier 📅 2026-12-21 ⏰ 08:00" });
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(1);
	});

	it("include and exclude folders", async () => {
		settings.includeFolders = "Work, Personal/";
		settings.excludeFolders = "Work/Archive";
		const vault = new MemoryVault({
			"Work/a.md": "- [ ] In work 📅 2026-12-24",
			"Work/Archive/b.md": "- [ ] Archived 📅 2026-12-24",
			"Personal/c.md": "- [ ] Personal 📅 2026-12-24",
			"Other/d.md": "- [ ] Other 📅 2026-12-24",
			"Workshop/e.md": "- [ ] Prefix trap 📅 2026-12-24",
		});
		await engine(vault).run();
		expect(liveNotes(fake).map((n) => n.title).sort()).toEqual(["In work", "Personal"]);
	});

	it("does nothing when task sync is off", async () => {
		settings.syncTasks = false;
		const vault = new MemoryVault({ "a.md": "- [ ] One 📅 2026-12-24" });
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(0);
	});
});

describe("updates", () => {
	it("changed date → patch", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Dentist 📅 2026-12-24" });
		await engine(vault).run();
		vault.files.set("a.md", "- [ ] Dentist 📅 2026-12-28 ⏰ 15:00");
		const r = await engine(vault).run();
		expect(r.updated).toBe(1);
		const n = liveNotes(fake)[0]!;
		expect(n.dueAt).toBe(local(2026, 12, 28, 15, 0));
		expect(n.reminderAt).toBe(local(2026, 12, 28, 15, 0));
		expect(liveNotes(fake)).toHaveLength(1);
	});

	it("changed text on the same line → patch title, same note", async () => {
		const vault = new MemoryVault({ "a.md": "# x\n- [ ] Dentist 📅 2026-12-24\n- [ ] Other 📅 2026-12-24" });
		await engine(vault).run();
		const id = liveNotes(fake).find((n) => n.title === "Dentist")!.id;
		vault.files.set("a.md", "# x\n- [ ] Dentist at 10 📅 2026-12-24\n- [ ] Other 📅 2026-12-24");
		const r = await engine(vault).run();
		expect(r).toMatchObject({ created: 0, updated: 1, trashed: 0 });
		expect(fake.state.notes.get(id)!.title).toBe("Dentist at 10");
	});

	it("deleting a task does not hand its note to the next, unrelated task", async () => {
		const vault = new MemoryVault({
			"a.md": "# x\n- [ ] Renew passport 📅 2027-01-15\n- [ ] Old thing 📅 2026-11-01\n- [ ] Undated one",
		});
		await engine(vault).run();
		expect(liveNotes(fake).map((n) => n.title)).toEqual(["Renew passport"]);
		vault.files.set("a.md", "# x\n- [ ] Old thing 📅 2026-11-01\n- [ ] Undated one");
		const r = await engine(vault).run();
		expect(r).toMatchObject({ created: 0, updated: 0, trashed: 1 });
		expect(liveNotes(fake)).toHaveLength(0);
	});

	it("text edited and moved: block id keeps the link", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Report 📅 2026-12-24 ^rep" });
		await engine(vault).run();
		const id = liveNotes(fake)[0]!.id;
		vault.files.set("a.md", "intro\n\n- [ ] Final report 📅 2026-12-24 ^rep");
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(1);
		expect(fake.state.notes.get(id)!.title).toBe("Final report");
	});

	it("date removed → reminder cleared, note kept", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Dentist 📅 2026-12-24" });
		await engine(vault).run();
		vault.files.set("a.md", "- [ ] Dentist");
		await engine(vault).run();
		const n = liveNotes(fake)[0]!;
		expect(n.dueAt).toBeNull();
		expect(n.reminderAt).toBeNull();
	});

	it("does not overwrite edits made in Spuntly when nothing changed in the vault", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Dentist 📅 2026-12-24" });
		await engine(vault).run();
		const id = liveNotes(fake)[0]!.id;
		fake.userEdit(id, { text: "my own notes", title: "Dentist (Dr. Rossi)" });
		clock += 60000;
		await engine(vault).run();
		expect(fake.state.notes.get(id)!.text).toBe("my own notes");
		expect(fake.state.notes.get(id)!.title).toBe("Dentist (Dr. Rossi)");
	});
});

describe("done, both ways", () => {
	it("checked in Obsidian → done in Spuntly; unchecked → not done", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24" });
		await engine(vault).run();
		vault.files.set("a.md", "- [x] Pay 📅 2026-12-24 ✅ 2026-12-21");
		await engine(vault).run();
		expect(liveNotes(fake)[0]!.done).toBe(true);
		vault.files.set("a.md", "- [ ] Pay 📅 2026-12-24");
		await engine(vault).run();
		expect(liveNotes(fake)[0]!.done).toBe(false);
	});

	it("done in Spuntly → task checked in the file (CRLF kept, other lines untouched)", async () => {
		const original = "# List\r\n- [ ] Pay 📅 2026-12-24\r\n- [ ] Other 📅 2026-12-25\r\n";
		const vault = new MemoryVault({ "a.md": original });
		await engine(vault).run();
		const pay = liveNotes(fake).find((n) => n.title === "Pay")!;
		clock += 60000;
		fake.userEdit(pay.id, { done: true });
		const r = await engine(vault).run();
		expect(r.checkedInVault).toBe(1);
		expect(vault.get("a.md")).toBe("# List\r\n- [x] Pay 📅 2026-12-24 ✅ 2026-12-21\r\n- [ ] Other 📅 2026-12-25\r\n");
		// stable afterwards
		const r2 = await engine(vault).run();
		expect(r2).toEqual({ created: 0, updated: 0, trashed: 0, checkedInVault: 0 });
		expect(fake.state.notes.get(pay.id)!.done).toBe(true);
	});

	it("reopened in Spuntly → task unchecked", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24" });
		await engine(vault).run();
		const id = liveNotes(fake)[0]!.id;
		fake.userEdit(id, { done: true });
		await engine(vault).run();
		expect(vault.get("a.md")).toContain("- [x] Pay");
		fake.userEdit(id, { done: false });
		await engine(vault).run();
		expect(vault.get("a.md")).toBe("- [ ] Pay 📅 2026-12-24");
	});

	it("note deleted in Spuntly → left alone, not recreated", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24" });
		await engine(vault).run();
		const id = liveNotes(fake)[0]!.id;
		fake.userDelete(id);
		await engine(vault).run();
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(0);
		expect(fake.state.notes.size).toBe(1);
		vault.files.set("a.md", "- [ ] Pay 📅 2026-12-30");
		await engine(vault).run();
		expect(liveNotes(fake)).toHaveLength(0);
	});
});

describe("delete → trash, only plugin notes", () => {
	it("task deleted → its note goes to Spuntly's trash; other notes untouched", async () => {
		const mine = fake.seedNote({ title: "Written in Spuntly", dueAt: local(2026, 12, 24) });
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24\n- [ ] Keep 📅 2026-12-25" });
		await engine(vault).run();
		vault.files.set("a.md", "- [ ] Keep 📅 2026-12-25");
		const r = await engine(vault).run();
		expect(r.trashed).toBe(1);
		const deleted = [...fake.state.notes.values()].filter((n) => n.deleted);
		expect(deleted.map((n) => n.title)).toEqual(["Pay"]);
		expect(fake.state.notes.get(mine.id)!.deleted).toBe(false);
		const deletes = fake.state.requests.filter((q) => q.method === "DELETE");
		expect(deletes).toHaveLength(1);
	});

	it("file deleted → notes trashed", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24", "b.md": "- [ ] Stay 📅 2026-12-24" });
		await engine(vault).run();
		vault.files.delete("a.md");
		const r = await engine(vault).run();
		expect(r.trashed).toBe(1);
		expect(liveNotes(fake).map((n) => n.title)).toEqual(["Stay"]);
	});

	it("folder newly excluded → mapping forgotten, note NOT trashed", async () => {
		const vault = new MemoryVault({ "Old/a.md": "- [ ] Pay 📅 2026-12-24" });
		await engine(vault).run();
		settings.excludeFolders = "Old";
		const r = await engine(vault).run();
		expect(r.trashed).toBe(0);
		expect(liveNotes(fake)).toHaveLength(1);
		expect(Object.keys(state.mappings)).toHaveLength(0);
	});

	it("empty vault listing (vault not ready) → nothing trashed", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24" });
		await engine(vault).run();
		const empty = new MemoryVault({});
		const r = await engine(empty).run();
		expect(r.trashed).toBe(0);
		expect(liveNotes(fake)).toHaveLength(1);
	});
});

describe("renames", () => {
	it("rename event → same note, link updated, no trash, no duplicate", async () => {
		const vault = new MemoryVault({ "Inbox/a.md": "- [ ] Pay 📅 2026-12-24\n- [ ] Pay 📅 2026-12-24" });
		await engine(vault).run();
		const ids = liveNotes(fake).map((n) => n.id).sort();
		vault.rename("Inbox/a.md", "Archive/b.md");
		expect(renameInMappings(state, "Inbox/a.md", "Archive/b.md")).toBe(2);
		const r = await engine(vault).run();
		expect(r).toMatchObject({ created: 0, trashed: 0, updated: 2 });
		expect(liveNotes(fake).map((n) => n.id).sort()).toEqual(ids);
		expect(liveNotes(fake)[0]!.text).toContain("file=Archive%2Fb.md");
	});

	it("folder rename event moves every mapping under it", async () => {
		const vault = new MemoryVault({ "Inbox/x/a.md": "- [ ] A 📅 2026-12-24", "Inbox/b.md": "- [ ] B 📅 2026-12-24" });
		await engine(vault).run();
		vault.rename("Inbox/x/a.md", "Box/x/a.md");
		vault.rename("Inbox/b.md", "Box/b.md");
		expect(renameInMappings(state, "Inbox", "Box")).toBe(2);
		const r = await engine(vault).run();
		expect(r).toMatchObject({ created: 0, trashed: 0 });
	});

	it("renamed while Obsidian was closed (no event) → matched by text, no duplicate", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24" });
		await engine(vault).run();
		const id = liveNotes(fake)[0]!.id;
		vault.rename("a.md", "z.md");
		const r = await engine(vault).run();
		expect(r).toMatchObject({ created: 0, trashed: 0, updated: 1 });
		expect(liveNotes(fake).map((n) => n.id)).toEqual([id]);
	});
});

describe("similarity", () => {
	it("scores edits high and unrelated text low", async () => {
		const { similarity } = await import("../src/sync");
		expect(similarity("dentist", "dentist at 10")).toBeGreaterThanOrEqual(0.5);
		expect(similarity("call mario", "call mario back tomorrow")).toBeGreaterThanOrEqual(0.5);
		expect(similarity("renew passport", "old thing")).toBeLessThan(0.5);
		expect(similarity("a", "a")).toBe(1);
	});
});

describe("scope helper", () => {
	it("inScope", () => {
		expect(inScope("a.md", { includeFolders: "", excludeFolders: "" })).toBe(true);
		expect(inScope("Work/a.md", { includeFolders: "Work", excludeFolders: "" })).toBe(true);
		expect(inScope("Workshop/a.md", { includeFolders: "Work", excludeFolders: "" })).toBe(false);
		expect(inScope("Work/T/a.md", { includeFolders: "", excludeFolders: "/Work/T/" })).toBe(false);
	});
});

describe("Spuntly closed", () => {
	it("run fails with OfflineError and changes nothing", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2026-12-24" });
		await fake.close();
		const dead = new SpuntlyClient(() => ({ port: fake.port, token: "tok" }));
		const e = new TaskSync(dead, vault, () => settings, state, () => clock);
		await expect(e.run()).rejects.toMatchObject({ name: "OfflineError" });
		expect(state.mappings).toEqual({});
		// reopen for afterEach
		await fake.listen();
	});
});
