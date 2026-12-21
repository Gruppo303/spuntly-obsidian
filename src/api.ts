/**
 * Client for the Spuntly local API (http://127.0.0.1:<port>/v1).
 *
 * Spuntly refuses any request that carries an Origin header, so requests go
 * through Node's http module, which never adds one (Obsidian's requestUrl and
 * the browser fetch run in a web context). Only 127.0.0.1 is ever contacted.
 */
import * as http from "http";

export const DEFAULT_PORT = 47321;
const TIMEOUT_MS = 5000;

export interface ApiNote {
	id: string;
	kind: "quick" | "long";
	title: string;
	text: string;
	html?: string;
	color?: string;
	urgent: boolean;
	pinned?: boolean;
	done: boolean;
	priority?: number;
	listId: string | null;
	tagIds: string[];
	dueAt: number | null;
	reminderAt: number | null;
	onDesktop?: boolean;
	archived: boolean;
	deleted: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface ApiNoteInput {
	kind?: "quick" | "long";
	title?: string;
	text?: string;
	appendText?: string;
	urgent?: boolean;
	done?: boolean;
	listId?: string;
	tagIds?: string[];
	dueAt?: number;
	reminderAt?: number;
	archived?: boolean;
}

export interface ApiList {
	id: string;
	name: string;
	color?: string;
	icon?: string;
}

export interface ApiTag {
	id: string;
	name: string;
	color?: string;
}

export interface ApiHealth {
	ok: boolean;
	app: string;
	version: string;
}

export interface ApiFocus {
	running: boolean;
	phase: "focus" | "breakReady" | "break" | "focusReady" | null;
	paused: boolean;
	phaseEndsAt: number | null;
	remainingMs: number | null;
	plannedMs: number | null;
	intention: string;
	todayFocusMs: number;
	todayRounds: number;
	now: number;
}

export interface ApiPairResult {
	token: string;
	app: string;
	port: number;
}

export interface NotesQuery {
	listId?: string;
	tagId?: string;
	updatedSince?: number;
	includeDeleted?: boolean;
	limit?: number;
	offset?: number;
}

/** Spuntly answered with an error status. */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "ApiError";
	}
}

/** Spuntly could not be reached (not running, API off, wrong port). */
export class OfflineError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OfflineError";
	}
}

export interface ClientConfig {
	port: number;
	token: string;
}

interface RawResponse {
	status: number;
	body: string;
}

export class SpuntlyClient {
	constructor(private readonly config: () => ClientConfig) {}

	private send(method: string, path: string, body: unknown, auth: boolean): Promise<RawResponse> {
		const { port, token } = this.config();
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const headers: Record<string, string> = {
			Host: `127.0.0.1:${port}`,
			Accept: "application/json",
		};
		if (payload !== undefined) {
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = String(Buffer.byteLength(payload));
		}
		if (auth && token) headers.Authorization = `Bearer ${token}`;
		return new Promise<RawResponse>((resolve, reject) => {
			const req = http.request(
				{ host: "127.0.0.1", port, method, path: `/v1${path}`, headers, agent: false },
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c: Buffer) => chunks.push(c));
					res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
					res.on("error", (e) => reject(new OfflineError(e.message)));
				},
			);
			req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("timeout")));
			req.on("error", (e) => reject(new OfflineError(e.message)));
			if (payload !== undefined) req.write(payload);
			req.end();
		});
	}

	async request<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
		const res = await this.send(method, path, body, auth);
		let data: unknown = null;
		if (res.body) {
			try {
				data = JSON.parse(res.body);
			} catch {
				data = null;
			}
		}
		if (res.status < 200 || res.status >= 300) {
			const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
			throw new ApiError(res.status, err?.code ?? String(res.status), err?.message ?? `HTTP ${res.status}`);
		}
		return data as T;
	}

	health(): Promise<ApiHealth> {
		return this.request<ApiHealth>("GET", "/health", undefined, false);
	}

	async listNotes(query: NotesQuery = {}): Promise<ApiNote[]> {
		const params: string[] = [];
		for (const [k, v] of Object.entries(query)) {
			if (v === undefined || v === "") continue;
			params.push(`${k}=${encodeURIComponent(String(v))}`);
		}
		const qs = params.length ? `?${params.join("&")}` : "";
		return (await this.request<ApiNote[]>("GET", `/notes${qs}`)) ?? [];
	}

	/** Every page of a notes query. */
	async listAllNotes(query: NotesQuery = {}): Promise<ApiNote[]> {
		const limit = 1000;
		const out: ApiNote[] = [];
		for (let offset = 0; offset < 100000; offset += limit) {
			const page = await this.listNotes({ ...query, limit, offset });
			out.push(...page);
			if (page.length < limit) break;
		}
		return out;
	}

	createNote(input: ApiNoteInput): Promise<ApiNote> {
		return this.request<ApiNote>("POST", "/notes", input);
	}

	getNote(id: string): Promise<ApiNote> {
		return this.request<ApiNote>("GET", `/notes/${encodeURIComponent(id)}`);
	}

	patchNote(id: string, input: ApiNoteInput): Promise<ApiNote> {
		return this.request<ApiNote>("PATCH", `/notes/${encodeURIComponent(id)}`, input);
	}

	/** Moves the note to Spuntly's trash (recoverable). */
	async trashNote(id: string): Promise<void> {
		await this.request<null>("DELETE", `/notes/${encodeURIComponent(id)}`);
	}

	async lists(): Promise<ApiList[]> {
		return (await this.request<ApiList[]>("GET", "/lists")) ?? [];
	}

	createList(name: string): Promise<ApiList> {
		return this.request<ApiList>("POST", "/lists", { name });
	}

	async tags(): Promise<ApiTag[]> {
		return (await this.request<ApiTag[]>("GET", "/tags")) ?? [];
	}

	focusStart(body: { minutes?: number; intention?: string; noteId?: string }): Promise<ApiFocus> {
		return this.request<ApiFocus>("POST", "/focus/start", body);
	}

	/** One pairing poll. Null while Spuntly has no answer yet. */
	async pairPoll(code: string): Promise<ApiPairResult | "refused" | null> {
		try {
			return await this.request<ApiPairResult>("GET", `/pair/${encodeURIComponent(code)}`, undefined, false);
		} catch (e) {
			if (e instanceof OfflineError) return null;
			if (e instanceof ApiError && e.status === 404) return null;
			if (e instanceof ApiError && e.status === 410) return "refused";
			throw e;
		}
	}
}
