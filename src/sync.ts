/**
 * Two-way sync between dated Obsidian tasks and Spuntly reminders.
 * No Obsidian imports: the vault is reached through VaultPort, so the logic is
 * tested against a fake Spuntly server.
 */
import { ApiError, ApiNote, ApiNoteInput, SpuntlyClient } from "./api";
import {
	ParsedTask,
	hasDate,
	normalizeText,
	parseTasks,
	parseTimeSetting,
	setTaskDone,
	taskSchedule,
} from "./parser";

export interface VaultPort {
	vaultName(): string;
	/** Paths of all Markdown files in the vault. */
	markdownFiles(): string[];
	read(path: string): Promise<string>;
	/** Atomic read-modify-write of a file (Vault.process in Obsidian). */
	process(path: string, fn: (data: string) => string): Promise<void>;
}

export interface TaskSyncSettings {
	syncTasks: boolean;
	defaultTime: string;
	listName: string;
	includeFolders: string;
	excludeFolders: string;
	ignorePast: boolean;
}

export interface TaskMapping {
	noteId: string;
	path: string;
	blockId: string | null;
	textKey: string;
	occurrence: number;
	line: number;
	/** What the plugin last sent to (or saw in) Spuntly. */
	title: string;
	text: string;
	dueAt: number | null;
	reminderAt: number | null;
	done: boolean;
	/** The note was deleted in Spuntly: leave it alone and don't recreate it. */
	detached?: boolean;
}

export interface SyncState {
	mappings: Record<string, TaskMapping>;
	/** Time of the last successful pull of Spuntly changes (ms). */
	remoteCursor: number;
	listId: string;
}

export interface SyncReport {
	created: number;
	updated: number;
	trashed: number;
	checkedInVault: number;
}

export function emptySyncState(): SyncState {
	return { mappings: {}, remoteCursor: 0, listId: "" };
}

/** Comma or newline separated folder list → normalized prefixes. */
export function folderList(value: string): string[] {
	return value
		.split(/[,\n]/u)
		.map((s) => s.trim().replace(/^\/+|\/+$/gu, ""))
		.filter((s) => s.length > 0);
}

function underFolder(path: string, folder: string): boolean {
	return path === folder || path.startsWith(`${folder}/`);
}

export function inScope(path: string, settings: Pick<TaskSyncSettings, "includeFolders" | "excludeFolders">): boolean {
	const include = folderList(settings.includeFolders);
	const exclude = folderList(settings.excludeFolders);
	if (include.length > 0 && !include.some((f) => underFolder(path, f))) return false;
	return !exclude.some((f) => underFolder(path, f));
}

export function taskKey(path: string, blockId: string | null, textKey: string, occurrence: number): string {
	return blockId ? `${path}#^${blockId}` : `${path}#${textKey}#${occurrence}`;
}

export function obsidianLink(vault: string, path: string): string {
	return `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(path)}`;
}

export function noteText(vault: string, path: string): string {
	return `${path}\n${obsidianLink(vault, path)}`;
}

function bigrams(s: string): string[] {
	const t = s.replace(/\s+/gu, " ");
	if (t.length < 2) return [t];
	const out: string[] = [];
	for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
	return out;
}

/** Dice coefficient on character bigrams: 1 = same text, 0 = nothing in common. */
export function similarity(a: string, b: string): number {
	if (a === b) return 1;
	const x = bigrams(a);
	const y = bigrams(b);
	const counts = new Map<string, number>();
	for (const g of x) counts.set(g, (counts.get(g) ?? 0) + 1);
	let common = 0;
	for (const g of y) {
		const c = counts.get(g) ?? 0;
		if (c > 0) {
			common++;
			counts.set(g, c - 1);
		}
	}
	return (2 * common) / (x.length + y.length);
}

function localDay(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface FoundTask {
	key: string;
	path: string;
	task: ParsedTask;
	textKey: string;
	occurrence: number;
}

/** Tasks of one file with their keys. */
export function keyedTasks(path: string, content: string): FoundTask[] {
	const counts = new Map<string, number>();
	return parseTasks(content).map((task) => {
		const textKey = normalizeText(task.title);
		const occurrence = counts.get(textKey) ?? 0;
		counts.set(textKey, occurrence + 1);
		return { key: taskKey(path, task.blockId, textKey, occurrence), path, task, textKey, occurrence };
	});
}

/** Keys of the mappings that point to files under `oldPath`, re-pointed to `newPath`. */
export function renameInMappings(state: SyncState, oldPath: string, newPath: string): number {
	let moved = 0;
	const next: Record<string, TaskMapping> = {};
	for (const [key, m] of Object.entries(state.mappings)) {
		let path = m.path;
		if (path === oldPath) path = newPath;
		else if (path.startsWith(`${oldPath}/`)) path = newPath + path.slice(oldPath.length);
		if (path !== m.path) {
			moved++;
			const updated = { ...m, path };
			next[taskKey(path, m.blockId, m.textKey, m.occurrence)] = updated;
		} else {
			next[key] = m;
		}
	}
	state.mappings = next;
	return moved;
}

export class TaskSync {
	constructor(
		private readonly client: SpuntlyClient,
		private readonly vault: VaultPort,
		private readonly settings: () => TaskSyncSettings,
		private readonly state: SyncState,
		private readonly now: () => number = () => Date.now(),
	) {}

	/** Id of the Spuntly list for new notes; created when missing. */
	async ensureList(): Promise<string> {
		const name = this.settings().listName.trim() || "Obsidian";
		const lists = await this.client.lists();
		const byId = lists.find((l) => l.id === this.state.listId);
		if (byId && byId.name.toLowerCase() === name.toLowerCase()) return byId.id;
		const byName = lists.find((l) => l.name.toLowerCase() === name.toLowerCase());
		const list = byName ?? (await this.client.createList(name));
		this.state.listId = list.id;
		return list.id;
	}

	async run(): Promise<SyncReport> {
		const report: SyncReport = { created: 0, updated: 0, trashed: 0, checkedInVault: 0 };
		const settings = this.settings();
		if (!settings.syncTasks) return report;
		const startedAt = this.now();

		await this.pullRemoteChanges(report);
		await this.pushVaultTasks(report, settings);

		this.state.remoteCursor = startedAt;
		return report;
	}

	/** Spuntly → vault: notes done or reopened in Spuntly, notes deleted there. */
	private async pullRemoteChanges(report: SyncReport): Promise<void> {
		const byNote = new Map<string, TaskMapping>();
		for (const m of Object.values(this.state.mappings)) byNote.set(m.noteId, m);
		if (byNote.size === 0) return;

		const since = Math.max(0, this.state.remoteCursor - 10000);
		const changed = await this.client.listAllNotes({ updatedSince: since, includeDeleted: true });
		const edits = new Map<string, { mapping: TaskMapping; done: boolean }[]>();
		for (const note of changed) {
			const m = byNote.get(note.id);
			if (!m || m.detached) continue;
			if (note.deleted) {
				m.detached = true;
				continue;
			}
			if (note.done !== m.done) {
				const list = edits.get(m.path) ?? [];
				list.push({ mapping: m, done: note.done });
				edits.set(m.path, list);
			}
		}

		const today = localDay(this.now());
		for (const [path, list] of edits) {
			if (!this.vault.markdownFiles().includes(path)) continue;
			await this.vault.process(path, (data) => {
				const tasks = keyedTasks(path, data);
				const lines = data.split("\n");
				for (const { mapping, done } of list) {
					const found =
						tasks.find((t) => t.key === taskKey(mapping.path, mapping.blockId, mapping.textKey, mapping.occurrence)) ??
						tasks.find((t) => t.task.line === mapping.line && t.textKey === mapping.textKey);
					if (!found) continue;
					const line = lines[found.task.line];
					if (line === undefined) continue;
					if (found.task.done === done) {
						mapping.done = done;
						continue;
					}
					lines[found.task.line] = setTaskDone(line, found.task.statusIndex, done, today);
					mapping.done = done;
					report.checkedInVault++;
				}
				return lines.join("\n");
			});
		}
	}

	/** Vault → Spuntly: create, update and trash notes. */
	private async pushVaultTasks(report: SyncReport, settings: TaskSyncSettings): Promise<void> {
		const vaultName = this.vault.vaultName();
		const files = this.vault.markdownFiles();
		const fileSet = new Set(files);
		const defaultTime = parseTimeSetting(settings.defaultTime);
		const today = localDay(this.now());

		// 1. Scan the vault.
		const found: FoundTask[] = [];
		const unreadable = new Set<string>();
		for (const path of files) {
			if (!inScope(path, settings)) continue;
			let content: string;
			try {
				content = await this.vault.read(path);
			} catch {
				unreadable.add(path);
				continue;
			}
			found.push(...keyedTasks(path, content));
		}

		// 2. Match tasks to mappings.
		const pairs: { mapping: TaskMapping; task: FoundTask }[] = [];
		const freeTasks = new Map<string, FoundTask>();
		for (const t of found) freeTasks.set(t.key, t);
		const freeMappings = new Map<string, TaskMapping>(Object.entries(this.state.mappings));
		for (const [key, mapping] of [...freeMappings]) {
			const t = freeTasks.get(key);
			if (t) {
				pairs.push({ mapping, task: t });
				freeTasks.delete(key);
				freeMappings.delete(key);
			}
		}
		const pairUp = (accept: (m: TaskMapping, t: FoundTask) => boolean): void => {
			for (const [mk, mapping] of [...freeMappings]) {
				for (const [tk, t] of freeTasks) {
					if (!accept(mapping, t)) continue;
					pairs.push({ mapping, task: t });
					freeTasks.delete(tk);
					freeMappings.delete(mk);
					break;
				}
			}
		};
		// Same block id in another file (file renamed or task moved while Obsidian was closed).
		pairUp((m, t) => m.blockId !== null && m.blockId === t.task.blockId && m.textKey === t.textKey);
		// Same text, different file (moved or renamed outside Obsidian).
		pairUp((m, t) => m.textKey === t.textKey && !fileSet.has(m.path));
		// Same file, text edited: the most similar dated task, preferring the same line.
		for (const [mk, mapping] of [...freeMappings]) {
			let best: { key: string; t: FoundTask; score: number } | null = null;
			for (const [tk, t] of freeTasks) {
				if (t.path !== mapping.path || !hasDate(t.task)) continue;
				const sim = similarity(mapping.textKey, t.textKey);
				if (sim < 0.5) continue;
				const score = sim + (t.task.line === mapping.line ? 1 : 0);
				if (!best || score > best.score) best = { key: tk, t, score };
			}
			if (best) {
				pairs.push({ mapping, task: best.t });
				freeTasks.delete(best.key);
				freeMappings.delete(mk);
			}
		}

		const mappings: Record<string, TaskMapping> = {};
		let listId: string | null = null;
		const getListId = async (): Promise<string> => {
			listId ??= await this.ensureList();
			return listId;
		};

		// 3. Update matched notes.
		const update = async (mapping: TaskMapping, t: FoundTask): Promise<void> => {
			const m: TaskMapping = {
				...mapping,
				path: t.path,
				blockId: t.task.blockId,
				textKey: t.textKey,
				occurrence: t.occurrence,
				line: t.task.line,
			};
			mappings[t.key] = m;
			if (m.detached) return;
			const sched = taskSchedule(t.task, defaultTime);
			const text = noteText(vaultName, t.path);
			const patch: ApiNoteInput = {};
			if (t.task.title !== m.title) patch.title = t.task.title;
			if (text !== m.text) patch.text = text;
			if (sched.dueAt !== m.dueAt) patch.dueAt = sched.dueAt ?? 0;
			if (sched.reminderAt !== m.reminderAt) patch.reminderAt = sched.reminderAt ?? 0;
			if (t.task.done !== m.done) patch.done = t.task.done;
			if (Object.keys(patch).length === 0) return;
			try {
				await this.client.patchNote(m.noteId, patch);
			} catch (e) {
				if (e instanceof ApiError && e.status === 404) {
					m.detached = true;
					return;
				}
				throw e;
			}
			m.title = t.task.title;
			m.text = text;
			m.dueAt = sched.dueAt;
			m.reminderAt = sched.reminderAt;
			m.done = t.task.done;
			report.updated++;
		};
		for (const { mapping, task } of pairs) await update(mapping, task);

		// 4. Create notes for new dated open tasks. A note the plugin made earlier
		// (same title and link, in the plugin's list, not mapped) is adopted instead:
		// this covers lost plugin data and a second computer whose Spuntly syncs the
		// same notes.
		let adoptable: Map<string, ApiNote[]> | null = null;
		const findAdoptable = async (title: string, text: string): Promise<ApiNote | null> => {
			if (adoptable === null) {
				adoptable = new Map();
				const known = new Set(Object.values(this.state.mappings).map((m) => m.noteId));
				for (const m of Object.values(mappings)) known.add(m.noteId);
				for (const n of await this.client.listAllNotes({ listId: await getListId() })) {
					if (n.deleted || known.has(n.id)) continue;
					const k = `${n.title}\n${n.text}`;
					adoptable.set(k, [...(adoptable.get(k) ?? []), n]);
				}
			}
			const list = adoptable.get(`${title}\n${text}`);
			return list?.shift() ?? null;
		};
		for (const t of freeTasks.values()) {
			if (t.task.done || !hasDate(t.task)) continue;
			const sched = taskSchedule(t.task, defaultTime);
			if (settings.ignorePast && sched.day !== null && sched.day < today) continue;
			const text = noteText(vaultName, t.path);
			const existing = await findAdoptable(t.task.title, text);
			if (existing) {
				const adopted: TaskMapping = {
					noteId: existing.id,
					path: t.path,
					blockId: t.task.blockId,
					textKey: t.textKey,
					occurrence: t.occurrence,
					line: t.task.line,
					title: existing.title,
					text: existing.text,
					dueAt: existing.dueAt,
					reminderAt: existing.reminderAt,
					done: existing.done,
				};
				this.state.mappings[t.key] = adopted;
				await update(adopted, t);
				continue;
			}
			const note: ApiNote = await this.client.createNote({
				kind: "quick",
				title: t.task.title,
				text,
				dueAt: sched.dueAt ?? undefined,
				reminderAt: sched.reminderAt ?? undefined,
				listId: await getListId(),
			});
			const created: TaskMapping = {
				noteId: note.id,
				path: t.path,
				blockId: t.task.blockId,
				textKey: t.textKey,
				occurrence: t.occurrence,
				line: t.task.line,
				title: t.task.title,
				text,
				dueAt: sched.dueAt,
				reminderAt: sched.reminderAt,
				done: false,
			};
			mappings[t.key] = created;
			// Saved at once (a new key, unused by any mapping), so a failure later cannot cause duplicates.
			this.state.mappings[t.key] = created;
			report.created++;
		}

		// 5. Tasks that are gone: move their notes to Spuntly's trash.
		const vaultLooksEmpty = files.length === 0;
		for (const [key, m] of freeMappings) {
			const fileExists = fileSet.has(m.path);
			if (unreadable.has(m.path) || vaultLooksEmpty) {
				mappings[key] = m; // can't tell: keep
				continue;
			}
			if (fileExists && !inScope(m.path, settings)) continue; // folder excluded: forget, don't touch
			if (m.detached) continue;
			try {
				await this.client.trashNote(m.noteId);
			} catch (e) {
				if (!(e instanceof ApiError && e.status === 404)) {
					mappings[key] = m;
					throw e;
				}
			}
			report.trashed++;
		}

		this.state.mappings = mappings;
	}
}
