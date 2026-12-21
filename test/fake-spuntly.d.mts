import type { Server } from "node:http";
import type { ApiFocus, ApiList, ApiNote, ApiNoteInput, ApiTag } from "../src/api";

export interface RecordedRequest {
	method: string;
	path: string;
	query: string;
	headers: Record<string, string | string[] | undefined>;
	rawHeaderNames: string[];
	at: number;
}

export interface FakeState {
	token: string;
	notes: Map<string, ApiNote>;
	lists: ApiList[];
	tags: ApiTag[];
	focus: ApiFocus;
	focusEnabled: boolean;
	locked: boolean;
	requests: RecordedRequest[];
}

export interface FakeSpuntly {
	state: FakeState;
	server: Server;
	readonly port: number;
	listen(): Promise<number>;
	close(): Promise<void>;
	approvePair(code: string): string;
	refusePair(code: string): void;
	addTag(name: string): ApiTag;
	seedNote(input: ApiNoteInput & { tagIds?: string[] }): ApiNote;
	userEdit(id: string, input: ApiNoteInput): ApiNote;
	userDelete(id: string): void;
}

export function createFakeSpuntly(opts?: { port?: number; token?: string; log?: string; clock?: () => number }): FakeSpuntly;
