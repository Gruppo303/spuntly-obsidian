/**
 * One-click pairing: open spuntly://collega/obsidian/<code>, then poll
 * GET /v1/pair/<code> until Spuntly hands over a token.
 */
import { SpuntlyClient } from "./api";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 32 random characters from [A-Za-z0-9], without modulo bias. */
export function makePairCode(randomBytes: (n: number) => Uint8Array, length = 32): string {
	let out = "";
	while (out.length < length) {
		for (const b of randomBytes(length * 2)) {
			if (b >= 248) continue; // 248 = 62 * 4
			out += ALPHABET[b % 62];
			if (out.length === length) break;
		}
	}
	return out;
}

export function pairUrl(code: string, app = "obsidian"): string {
	return `spuntly://collega/${app}/${code}`;
}

export type PairOutcome =
	| { kind: "paired"; token: string; port: number }
	| { kind: "refused" }
	| { kind: "timeout" }
	| { kind: "cancelled" };

export async function pairWithSpuntly(opts: {
	client: SpuntlyClient;
	code: string;
	openUrl: (url: string) => void;
	sleep: (ms: number) => Promise<void>;
	isCancelled?: () => boolean;
	now?: () => number;
	timeoutMs?: number;
	intervalMs?: number;
}): Promise<PairOutcome> {
	const now = opts.now ?? (() => Date.now());
	const timeoutMs = opts.timeoutMs ?? 120000;
	const intervalMs = opts.intervalMs ?? 1000;
	opts.openUrl(pairUrl(opts.code));
	const deadline = now() + timeoutMs;
	while (now() < deadline) {
		if (opts.isCancelled?.()) return { kind: "cancelled" };
		const res = await opts.client.pairPoll(opts.code);
		if (res === "refused") return { kind: "refused" };
		if (res && res.token) return { kind: "paired", token: res.token, port: res.port };
		if (opts.isCancelled?.()) return { kind: "cancelled" };
		await opts.sleep(intervalMs);
	}
	return { kind: "timeout" };
}
