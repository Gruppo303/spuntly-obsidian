import {
	Editor,
	MarkdownFileInfo,
	MarkdownView,
	Notice,
	Plugin,
	TAbstractFile,
	TFile,
	TFolder,
	debounce,
	getLanguage,
	moment,
	normalizePath,
	requireApiVersion,
} from "obsidian";
import { ApiError, ApiNoteInput, OfflineError, SpuntlyClient } from "./api";
import {
	DailyImportState,
	DailyNotesConfig,
	DailyPort,
	importTaggedNotes,
} from "./daily";
import { Strings, fill, stringsFor } from "./i18n";
import { makePairCode, pairWithSpuntly } from "./pairing";
import { hasDate, normalizeText, parseTaskLine, parseTimeSetting, taskSchedule } from "./parser";
import { DEFAULT_SETTINGS, SpuntlySettingTab, SpuntlySettings } from "./settings";
import {
	SyncReport,
	SyncState,
	TaskSync,
	VaultPort,
	emptySyncState,
	keyedTasks,
	noteText,
	renameInMappings,
} from "./sync";

export type ConnectionState = "unknown" | "ok" | "offline" | "notConnected" | "unauthorized" | "locked";

/**
 * What this computer keeps: the Spuntly port, the task ↔ note links and the
 * imported note ids belong to the Spuntly installed here, so they are stored
 * per device. A vault synced to another computer brings the shared settings
 * along, not this state.
 */
interface DeviceData {
	port?: number;
	/** Only when the app has no secret storage (before Obsidian 1.11.4). */
	token?: string;
	sync?: SyncState;
	imported?: DailyImportState;
}

interface PluginData {
	settings?: Partial<SpuntlySettings>;
	devices?: Record<string, DeviceData>;
	/** Data written by an older layout (kept for upgrades). */
	sync?: SyncState;
	imported?: DailyImportState;
}

const DEVICE_KEY = "spuntly-device-id";
const SECRET_ID = "spuntly-token";

export default class SpuntlyPlugin extends Plugin {
	settings: SpuntlySettings = { ...DEFAULT_SETTINGS };
	syncState: SyncState = emptySyncState();
	importState: DailyImportState = { importedIds: [] };
	t: Strings = stringsFor("en");
	client!: SpuntlyClient;
	state: ConnectionState = "unknown";
	appVersion = "";
	pairing = false;

	private pairingCancelled = false;
	private statusBarEl: HTMLElement | null = null;
	private syncing = false;
	private syncAgain = false;
	private intervalId: number | null = null;
	private requestSync = debounce(() => void this.sync(false), 4000, true);

	async onload(): Promise<void> {
		this.t = stringsFor(typeof getLanguage === "function" ? getLanguage() : "en");
		await this.loadPluginData();
		this.client = new SpuntlyClient(() => ({ port: this.settings.port, token: this.settings.token }));

		this.addSettingTab(new SpuntlySettingTab(this.app, this));

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("spuntly-statusbar", "mod-clickable");
		this.registerDomEvent(this.statusBarEl, "click", () => void this.sync(true));
		this.renderStatusBar();

		this.addCommand({
			id: "sync-now",
			name: this.t.cmdSyncNow,
			callback: () => void this.sync(true),
		});
		this.addCommand({
			id: "send-current-line",
			name: this.t.cmdSendLine,
			editorCallback: (editor, ctx) => void this.sendCurrentLine(editor, ctx),
		});
		this.addCommand({
			id: "note-from-selection",
			name: this.t.cmdNoteFromSelection,
			editorCheckCallback: (checking, editor, ctx) => {
				if (!editor.somethingSelected()) return false;
				if (!checking) void this.noteFromSelection(editor, ctx);
				return true;
			},
		});
		this.addCommand({
			id: "start-focus-session",
			name: this.t.cmdStartFocus,
			callback: () => void this.startFocus(),
		});

		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(
				this.app.vault.on("modify", (file) => {
					if (file instanceof TFile && file.extension === "md") this.requestSync();
				}),
			);
			this.registerEvent(this.app.vault.on("create", (file) => this.onVaultChange(file)));
			this.registerEvent(this.app.vault.on("delete", (file) => this.onVaultChange(file)));
			this.registerEvent(
				this.app.vault.on("rename", (file, oldPath) => {
					if (renameInMappings(this.syncState, oldPath, file.path) > 0) void this.savePluginData();
					this.onVaultChange(file);
				}),
			);
			this.restartInterval();
			void this.sync(false);
		});
	}

	onunload(): void {
		this.pairingCancelled = true;
		this.requestSync.cancel();
	}

	private onVaultChange(file: TAbstractFile): void {
		if (file instanceof TFolder || (file instanceof TFile && file.extension === "md")) this.requestSync();
	}

	restartInterval(): void {
		if (this.intervalId !== null) window.clearInterval(this.intervalId);
		const minutes = Math.min(Math.max(this.settings.intervalMinutes, 1), 60);
		this.intervalId = window.setInterval(() => void this.sync(false), minutes * 60 * 1000);
		this.registerInterval(this.intervalId);
	}

	// ---- data ----

	private deviceId = "";

	private async loadPluginData(): Promise<void> {
		const data = ((await this.loadData()) as PluginData | null) ?? {};
		const stored: unknown = this.app.loadLocalStorage(DEVICE_KEY);
		if (typeof stored === "string" && stored.length > 0) {
			this.deviceId = stored;
		} else {
			this.deviceId = makePairCode((n) => window.crypto.getRandomValues(new Uint8Array(n)), 16);
			this.app.saveLocalStorage(DEVICE_KEY, this.deviceId);
		}
		const device = data.devices?.[this.deviceId] ?? {};
		const shared: Partial<SpuntlySettings> = { ...(data.settings ?? {}) };
		const legacyToken = shared.token;
		const legacyPort = shared.port;
		delete shared.token;
		delete shared.port;
		this.settings = {
			...DEFAULT_SETTINGS,
			...shared,
			port: device.port ?? legacyPort ?? DEFAULT_SETTINGS.port,
			token: this.readSecret() ?? device.token ?? legacyToken ?? "",
		};
		this.syncState = { ...emptySyncState(), ...(device.sync ?? data.sync ?? {}) };
		this.importState = { importedIds: (device.imported ?? data.imported)?.importedIds ?? [] };
	}

	async savePluginData(): Promise<void> {
		const shared: Partial<SpuntlySettings> = { ...this.settings };
		delete shared.token;
		delete shared.port;
		const device: DeviceData = { port: this.settings.port, sync: this.syncState, imported: this.importState };
		if (!this.writeSecret(this.settings.token)) device.token = this.settings.token;
		// Re-read first: another computer may have written its own entry through vault sync.
		const current = ((await this.loadData()) as PluginData | null) ?? {};
		const data: PluginData = {
			settings: shared,
			devices: { ...(current.devices ?? {}), [this.deviceId]: device },
		};
		await this.saveData(data);
	}

	private readSecret(): string | null {
		if (!requireApiVersion("1.11.4")) return null;
		try {
			const v = this.app.secretStorage.getSecret(SECRET_ID);
			return v ? v : null;
		} catch {
			return null;
		}
	}

	/** Stores the token in Obsidian's secret storage. False when not available. */
	private writeSecret(token: string): boolean {
		if (!requireApiVersion("1.11.4")) return false;
		try {
			if ((this.app.secretStorage.getSecret(SECRET_ID) ?? "") !== token) {
				this.app.secretStorage.setSecret(SECRET_ID, token);
			}
			return true;
		} catch {
			return false;
		}
	}

	async saveSettings(): Promise<void> {
		await this.savePluginData();
	}

	// ---- connection ----

	async checkConnection(): Promise<ConnectionState> {
		try {
			const h = await this.client.health();
			this.appVersion = h.version ?? "";
		} catch {
			return this.setState("offline");
		}
		if (!this.settings.token) return this.setState("notConnected");
		try {
			await this.client.lists();
			return this.setState("ok");
		} catch (e) {
			return this.setState(this.stateFromError(e));
		}
	}

	private stateFromError(e: unknown): ConnectionState {
		if (e instanceof OfflineError) return "offline";
		if (e instanceof ApiError && e.status === 401) return "unauthorized";
		if (e instanceof ApiError && e.status === 423) return "locked";
		return this.state === "unknown" ? "offline" : this.state;
	}

	private setState(state: ConnectionState): ConnectionState {
		this.state = state;
		this.renderStatusBar();
		return state;
	}

	private renderStatusBar(syncing = false): void {
		const el = this.statusBarEl;
		if (!el) return;
		const t = this.t;
		const [text, tip] = syncing
			? [t.statusBarSyncing, t.statusBarTooltipOk]
			: this.state === "ok" || this.state === "unknown"
				? [t.statusBarOk, t.statusBarTooltipOk]
				: this.state === "offline"
					? [t.statusBarOffline, t.statusBarTooltipOffline]
					: [t.statusBarNotConnected, t.statusBarTooltipNotConnected];
		el.setText(text);
		el.setAttribute("aria-label", tip);
		el.toggleClass("spuntly-offline", this.state !== "ok" && this.state !== "unknown");
	}

	/** Shows a notice for a failure, only when the user asked for the action. */
	private explain(e: unknown): void {
		const t = this.t;
		if (e instanceof OfflineError) new Notice(t.noticeOffline);
		else if (e instanceof ApiError && e.status === 401) new Notice(t.noticeUnauthorized);
		else if (e instanceof ApiError && e.status === 423) new Notice(t.noticeLocked);
		else if (e instanceof ApiError && e.code === "forbidden" && e.message.toLowerCase().includes("focus"))
			new Notice(t.noticeFocusDisabled);
		else new Notice(fill(t.noticeError, { message: e instanceof Error ? e.message : String(e) }));
	}

	private ensureToken(interactive: boolean): boolean {
		if (this.settings.token) return true;
		if (interactive) new Notice(this.t.noticeNotConnected);
		this.setState("notConnected");
		return false;
	}

	async connect(): Promise<void> {
		if (this.pairing) return;
		this.pairing = true;
		this.pairingCancelled = false;
		const code = makePairCode((n) => window.crypto.getRandomValues(new Uint8Array(n)));
		try {
			const outcome = await pairWithSpuntly({
				client: this.client,
				code,
				openUrl: (url) => openExternal(url),
				sleep: (ms) => new Promise((r) => window.setTimeout(r, ms)),
				isCancelled: () => this.pairingCancelled,
			});
			if (outcome.kind === "paired") {
				this.settings.token = outcome.token;
				if (outcome.port > 0) this.settings.port = outcome.port;
				await this.saveSettings();
				new Notice(this.t.noticePaired);
				await this.checkConnection();
				void this.sync(false);
			} else if (outcome.kind === "refused") {
				new Notice(this.t.noticePairRefused);
			} else if (outcome.kind === "timeout") {
				new Notice(this.t.noticePairTimeout);
			}
		} catch (e) {
			this.explain(e);
		} finally {
			this.pairing = false;
		}
	}

	cancelPairing(): void {
		this.pairingCancelled = true;
	}

	// ---- sync ----

	/** The editor of an open note in editing mode, if any. */
	private openEditor(path: string): Editor | null {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === "source") return view.editor;
		}
		return null;
	}

	/**
	 * Changes a note: through the editor when the note is open (keeps cursor,
	 * selection and undo), otherwise with Vault.process.
	 */
	private async processFile(file: TFile, fn: (data: string) => string): Promise<void> {
		const editor = this.openEditor(file.path);
		if (!editor) {
			await this.app.vault.process(file, fn);
			return;
		}
		const before = editor.getValue();
		const after = fn(before);
		if (after === before) return;
		const a = before.split("\n");
		const b = after.split("\n");
		if (a.length === b.length) {
			for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) editor.setLine(i, b[i] ?? "");
		} else {
			const changes = [];
			let start = 0;
			while (start < a.length && start < b.length && a[start] === b[start]) start++;
			changes.push({ from: { line: start, ch: 0 }, to: { line: a.length - 1, ch: (a[a.length - 1] ?? "").length }, text: b.slice(start).join("\n") });
			editor.transaction({ changes });
		}
	}

	private vaultPort(): VaultPort {
		const vault = this.app.vault;
		const file = (path: string): TFile => {
			const f = vault.getFileByPath(path);
			if (!f) throw new Error(`File not found: ${path}`);
			return f;
		};
		return {
			vaultName: () => vault.getName(),
			markdownFiles: () => vault.getMarkdownFiles().map((f) => f.path),
			read: (path) => vault.cachedRead(file(path)),
			process: (path, fn) => this.processFile(file(path), fn),
		};
	}

	private dailyPort(): DailyPort {
		const vault = this.app.vault;
		return {
			exists: (path) => vault.getFileByPath(normalizePath(path)) !== null,
			read: (path) => {
				const f = vault.getFileByPath(normalizePath(path));
				return f ? vault.read(f) : Promise.resolve("");
			},
			create: async (path, content) => {
				const p = normalizePath(path);
				const parts = p.split("/").slice(0, -1);
				let dir = "";
				for (const part of parts) {
					dir = dir ? `${dir}/${part}` : part;
					if (!vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
				}
				await vault.create(p, content);
			},
			process: async (path, fn) => {
				const f = vault.getFileByPath(normalizePath(path));
				if (f) await this.processFile(f, fn);
			},
			readTemplate: async (path) => {
				const p = normalizePath(path);
				const f =
					vault.getFileByPath(p) ??
					vault.getFileByPath(`${p}.md`) ??
					this.app.metadataCache.getFirstLinkpathDest(p, "");
				return f ? vault.read(f) : null;
			},
		};
	}

	private async dailyNotesConfig(): Promise<DailyNotesConfig> {
		const config: DailyNotesConfig = { folder: "", format: "", template: "" };
		try {
			const path = normalizePath(`${this.app.vault.configDir}/daily-notes.json`);
			if (await this.app.vault.adapter.exists(path)) {
				const raw = JSON.parse(await this.app.vault.adapter.read(path)) as Partial<DailyNotesConfig>;
				config.folder = typeof raw.folder === "string" ? raw.folder : "";
				config.format = typeof raw.format === "string" ? raw.format : "";
				config.template = typeof raw.template === "string" ? raw.template : "";
			}
		} catch {
			// defaults
		}
		return config;
	}

	/** Runs one sync. `interactive` = the user asked for it: show the outcome. */
	async sync(interactive: boolean): Promise<void> {
		if (this.syncing) {
			this.syncAgain = true;
			return;
		}
		if (!this.ensureToken(interactive)) return;
		this.syncing = true;
		this.renderStatusBar(true);
		try {
			const report = await this.syncOnce();
			this.setState("ok");
			if (interactive) {
				new Notice(
					fill(this.t.noticeSynced, {
						created: report.created,
						updated: report.updated,
						trashed: report.trashed,
						checked: report.checkedInVault,
					}),
				);
			}
		} catch (e) {
			this.setState(this.stateFromError(e));
			if (interactive) this.explain(e);
		} finally {
			this.syncing = false;
			this.renderStatusBar();
			if (this.syncAgain) {
				this.syncAgain = false;
				this.requestSync();
			}
		}
	}

	private async syncOnce(): Promise<SyncReport> {
		const engine = new TaskSync(this.client, this.vaultPort(), () => this.settings, this.syncState);
		let report: SyncReport;
		try {
			report = await engine.run();
		} finally {
			await this.savePluginData();
		}
		const ownNoteIds = new Set(Object.values(this.syncState.mappings).map((m) => m.noteId));
		const res = await importTaggedNotes({
			client: this.client,
			port: this.dailyPort(),
			settings: this.settings,
			state: this.importState,
			config: await this.dailyNotesConfig(),
			format: (date, fmt) => moment(date).format(fmt),
			now: new Date(),
			ownNoteIds,
		});
		if (res.imported > 0) {
			await this.savePluginData();
			const msg = res.imported === 1 ? this.t.noticeImportedOne : this.t.noticeImported;
			new Notice(fill(msg, { count: res.imported, file: res.path ?? "" }));
		}
		return report;
	}

	// ---- commands ----

	private async listIdForNewNotes(): Promise<string> {
		const engine = new TaskSync(this.client, this.vaultPort(), () => this.settings, this.syncState);
		return engine.ensureList();
	}

	private async sendCurrentLine(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): Promise<void> {
		if (!this.ensureToken(true)) return;
		const lineNo = editor.getCursor().line;
		const line = editor.getLine(lineNo);
		if (!line.trim()) {
			new Notice(this.t.noticeLineEmpty);
			return;
		}
		const file = ctx.file;
		const vaultName = this.app.vault.getName();
		try {
			const task = parseTaskLine(line, lineNo);
			if (task && file) {
				const found = keyedTasks(file.path, editor.getValue()).find((k) => k.task.line === lineNo);
				if (found && this.syncState.mappings[found.key]) {
					await this.sync(true);
					return;
				}
				const sched = taskSchedule(task, parseTimeSetting(this.settings.defaultTime));
				const text = noteText(vaultName, file.path);
				const input: ApiNoteInput = {
					kind: "quick",
					title: task.title,
					text,
					listId: await this.listIdForNewNotes(),
					done: task.done || undefined,
				};
				if (sched.dueAt !== null) input.dueAt = sched.dueAt;
				if (sched.reminderAt !== null) input.reminderAt = sched.reminderAt;
				const note = await this.client.createNote(input);
				if (found) {
					this.syncState.mappings[found.key] = {
						noteId: note.id,
						path: file.path,
						blockId: task.blockId,
						textKey: normalizeText(task.title),
						occurrence: found.occurrence,
						line: lineNo,
						title: task.title,
						text,
						dueAt: hasDate(task) ? sched.dueAt : null,
						reminderAt: hasDate(task) ? sched.reminderAt : null,
						done: task.done,
					};
					await this.savePluginData();
				}
			} else {
				const title = line
					.replace(/^\s*(?:>\s*)*(?:[-*+]|\d+[.)])?\s*/u, "")
					.replace(/^#{1,6}\s+/u, "")
					.trim();
				await this.client.createNote({
					kind: "quick",
					title: title || line.trim(),
					text: file ? noteText(vaultName, file.path) : "",
					listId: await this.listIdForNewNotes(),
				});
			}
			new Notice(this.t.noticeLineSent);
			this.setState("ok");
		} catch (e) {
			this.setState(this.stateFromError(e));
			this.explain(e);
		}
	}

	private async noteFromSelection(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): Promise<void> {
		if (!this.ensureToken(true)) return;
		const selection = editor.getSelection().replace(/\r\n/gu, "\n");
		if (!selection.trim()) {
			new Notice(this.t.noticeSelectionEmpty);
			return;
		}
		const lines = selection.split("\n");
		const first = lines.findIndex((l) => l.trim().length > 0);
		const title = (lines[first] ?? "")
			.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/u, "")
			.replace(/^#{1,6}\s+/u, "")
			.trim()
			.slice(0, 200);
		const rest = lines.slice(first + 1).join("\n").trim();
		const link = ctx.file ? noteText(this.app.vault.getName(), ctx.file.path) : "";
		const text = [rest, link].filter((s) => s.length > 0).join("\n\n");
		try {
			await this.client.createNote({
				kind: rest.length > 0 ? "long" : "quick",
				title,
				text,
				listId: await this.listIdForNewNotes(),
			});
			new Notice(this.t.noticeNoteCreated);
			this.setState("ok");
		} catch (e) {
			this.setState(this.stateFromError(e));
			this.explain(e);
		}
	}

	private async startFocus(): Promise<void> {
		if (!this.ensureToken(true)) return;
		const editor = this.app.workspace.activeEditor?.editor;
		let intention = "";
		if (editor) {
			const raw = editor.somethingSelected() ? editor.getSelection() : editor.getLine(editor.getCursor().line);
			const task = parseTaskLine(raw);
			intention = (task ? task.title : raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "").replace(/^#{1,6}\s+/u, ""))
				.replace(/\s+/gu, " ")
				.trim();
		}
		const minutes = Math.min(Math.max(Math.round(this.settings.focusMinutes), 1), 180);
		try {
			await this.client.focusStart({ minutes, intention: intention.slice(0, 200) || undefined });
			new Notice(fill(this.t.noticeFocusStarted, { minutes }));
			this.setState("ok");
		} catch (e) {
			if (e instanceof ApiError && e.status === 403) {
				new Notice(this.t.noticeFocusDisabled);
				return;
			}
			this.setState(this.stateFromError(e));
			this.explain(e);
		}
	}
}

/** Opens a URL with the operating system (custom schemes like spuntly://). */
function openExternal(url: string): void {
	try {
		const electron = require("electron") as { shell?: { openExternal(u: string): Promise<void> } };
		if (electron.shell) {
			void electron.shell.openExternal(url).catch(() => window.open(url));
			return;
		}
	} catch {
		// fall through
	}
	window.open(url);
}
