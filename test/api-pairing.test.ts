import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import * as http from "node:http";
import { ApiError, SpuntlyClient } from "../src/api";
import { makePairCode, pairUrl, pairWithSpuntly } from "../src/pairing";
import { TaskSync, emptySyncState } from "../src/sync";
import { importTaggedNotes } from "../src/daily";
import type { FakeSpuntly } from "./fake-spuntly.mjs";
import { MemoryVault, startFake } from "./helpers";

let fake: FakeSpuntly;
let client: SpuntlyClient;

beforeEach(async () => {
	({ fake, client } = await startFake("tok"));
});
afterEach(async () => {
	await fake.close();
});

describe("fake server enforces the contract", () => {
	const raw = (headers: Record<string, string>, path = "/v1/health") =>
		new Promise<number>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port: fake.port, path, headers, setHost: false }, (res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			});
			req.on("error", reject);
			req.end();
		});

	it("refuses Origin, wrong Host and missing token", async () => {
		expect(await raw({ Host: `127.0.0.1:${fake.port}` })).toBe(200);
		expect(await raw({ Host: `localhost:${fake.port}` })).toBe(200);
		expect(await raw({ Host: `127.0.0.1:${fake.port}`, Origin: "app://obsidian.md" })).toBe(403);
		expect(await raw({ Host: `evil.example:${fake.port}` })).toBe(403);
		expect(await raw({ Host: `127.0.0.1:${fake.port}` }, "/v1/notes")).toBe(401);
	});
});

describe("every request of the plugin: no Origin, Host 127.0.0.1:<port>, Bearer token", () => {
	it("across sync, daily import, focus, lists, health and pairing", async () => {
		const vault = new MemoryVault({ "a.md": "- [ ] Pay 📅 2099-12-24\n- [ ] Gone 📅 2099-12-24" });
		const state = emptySyncState();
		const settings = {
			syncTasks: true,
			defaultTime: "09:00",
			listName: "Obsidian",
			includeFolders: "",
			excludeFolders: "",
			ignorePast: true,
		};
		await new TaskSync(client, vault, () => settings, state).run();
		vault.files.set("a.md", "- [x] Pay 📅 2099-12-24");
		await new TaskSync(client, vault, () => settings, state).run();
		const tag = fake.addTag("obsidian");
		fake.seedNote({ title: "t", tagIds: [tag.id] });
		await importTaggedNotes({
			client,
			port: vault,
			settings: { importTagged: true, tagName: "obsidian", heading: "## Spuntly" },
			state: { importedIds: [] },
			config: { folder: "", format: "", template: "" },
			format: () => "2099-01-01",
			now: new Date(),
			ownNoteIds: new Set(),
		});
		await client.health();
		await client.focusStart({ minutes: 25, intention: "Write" });
		await client.pairPoll("x".repeat(32));
		await client.trashNote(state.mappings[Object.keys(state.mappings)[0]!]!.noteId);

		const reqs = fake.state.requests;
		const kinds = new Set(reqs.map((r) => `${r.method} ${r.path.replace(/\/notes\/n[0-9a-z]+$/u, "/notes/:id").replace(/pair\/.*/u, "pair/:code")}`));
		expect([...kinds].sort()).toEqual(
			[
				"DELETE /v1/notes/:id",
				"GET /v1/health",
				"GET /v1/lists",
				"GET /v1/notes",
				"GET /v1/pair/:code",
				"GET /v1/tags",
				"PATCH /v1/notes/:id",
				"POST /v1/focus/start",
				"POST /v1/lists",
				"POST /v1/notes",
			].sort(),
		);
		expect(reqs.length).toBeGreaterThan(10);
		for (const r of reqs) {
			expect(r.headers.origin, `${r.method} ${r.path}`).toBeUndefined();
			expect(r.rawHeaderNames.map((h) => h.toLowerCase())).not.toContain("origin");
			expect(r.headers.host).toBe(`127.0.0.1:${fake.port}`);
			expect(r.headers.referer).toBeUndefined();
			const open = r.path === "/v1/health" || r.path.startsWith("/v1/pair/");
			expect(r.headers.authorization).toBe(open ? undefined : "Bearer tok");
		}
	});
});

describe("API errors", () => {
	it("401, 423 and 403 focus are typed", async () => {
		const bad = new SpuntlyClient(() => ({ port: fake.port, token: "nope" }));
		await expect(bad.lists()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
		fake.state.locked = true;
		await expect(client.lists()).rejects.toMatchObject({ status: 423, code: "locked" });
		fake.state.locked = false;
		fake.state.focusEnabled = false;
		const e = await client.focusStart({ minutes: 25 }).catch((x: unknown) => x);
		expect(e).toBeInstanceOf(ApiError);
		expect(e).toMatchObject({ status: 403, code: "forbidden" });
	});

	it("nothing listening → OfflineError", async () => {
		const c = new SpuntlyClient(() => ({ port: 1, token: "x" }));
		await expect(c.health()).rejects.toMatchObject({ name: "OfflineError" });
	});

	it("focus start sends minutes and intention", async () => {
		const f = await client.focusStart({ minutes: 50, intention: "Draft chapter 2" });
		expect(f).toMatchObject({ running: true, phase: "focus", plannedMs: 50 * 60000, intention: "Draft chapter 2" });
	});
});

describe("pairing", () => {
	const rnd = (n: number) => new Uint8Array(randomBytes(n));

	it("makes 32-char [A-Za-z0-9] codes", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const c = makePairCode(rnd);
			expect(c).toMatch(/^[A-Za-z0-9]{32}$/u);
			seen.add(c);
		}
		expect(seen.size).toBe(200);
		expect(pairUrl("abc")).toBe("spuntly://collega/obsidian/abc");
	});

	it("opens spuntly://collega/obsidian/<code>, polls, gets the token once", async () => {
		const opened: string[] = [];
		const code = makePairCode(rnd);
		const noAuth = new SpuntlyClient(() => ({ port: fake.port, token: "" }));
		let polls = 0;
		const outcome = await pairWithSpuntly({
			client: noAuth,
			code,
			openUrl: (u) => opened.push(u),
			sleep: async () => {
				polls++;
				if (polls === 3) fake.approvePair(code); // the user presses Connect
			},
			intervalMs: 1,
		});
		expect(opened).toEqual([`spuntly://collega/obsidian/${code}`]);
		expect(outcome).toEqual({ kind: "paired", token: `paired-${code.slice(0, 6)}`, port: fake.port });
		// delivered once
		expect(await noAuth.pairPoll(code)).toBeNull();
		// the token works
		const paired = new SpuntlyClient(() => ({ port: fake.port, token: (outcome as { token: string }).token }));
		await expect(paired.lists()).resolves.toEqual([]);
		const pollReqs = fake.state.requests.filter((r) => r.path === `/v1/pair/${code}`);
		expect(pollReqs.length).toBe(5); // 3 "not yet", 1 token, 1 after (gone)
	});

	it("refused → refused", async () => {
		const code = makePairCode(rnd);
		fake.refusePair(code);
		const outcome = await pairWithSpuntly({ client, code, openUrl: () => undefined, sleep: async () => undefined });
		expect(outcome).toEqual({ kind: "refused" });
	});

	it("Spuntly not running yet (connection refused) → keeps polling until timeout", async () => {
		const c = new SpuntlyClient(() => ({ port: 1, token: "" }));
		let t = 0;
		const outcome = await pairWithSpuntly({
			client: c,
			code: "a".repeat(32),
			openUrl: () => undefined,
			sleep: async (ms) => {
				t += ms;
			},
			now: () => t,
			timeoutMs: 5000,
			intervalMs: 1000,
		});
		expect(outcome).toEqual({ kind: "timeout" });
		expect(t).toBe(5000);
	});

	it("cancel", async () => {
		let cancelled = false;
		const outcome = await pairWithSpuntly({
			client,
			code: "b".repeat(32),
			openUrl: () => undefined,
			sleep: async () => {
				cancelled = true;
			},
			isCancelled: () => cancelled,
		});
		expect(outcome).toEqual({ kind: "cancelled" });
	});
});
