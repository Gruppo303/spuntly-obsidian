// A fake Spuntly local API, faithful to the contract (plugin-z4/contratto-api-locale.md):
// listens on 127.0.0.1 only, refuses any request with an Origin header (403),
// checks Host = 127.0.0.1:<port> or localhost:<port>, Bearer token on every route
// except GET /v1/health and GET /v1/pair/{code}.
// Used by the vitest suite and, as a script, by the real-Obsidian run:
//   node test/fake-spuntly.mjs --port 47321 --token secret [--log file.jsonl]
import http from "node:http";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function createFakeSpuntly(opts = {}) {
	const state = {
		token: opts.token ?? "test-token",
		notes: new Map(),
		lists: [],
		tags: [],
		focus: idleFocus(),
		focusEnabled: true,
		locked: false,
		pairs: new Map(), // code -> {status:"pending"|"approved"|"refused", token, app}
		requests: [],
		seq: 0,
		clock: opts.clock ?? (() => Date.now()),
	};
	let port = opts.port ?? 0;

	function idleFocus() {
		return {
			running: false,
			phase: null,
			paused: false,
			phaseEndsAt: null,
			remainingMs: null,
			plannedMs: null,
			intention: "",
			todayFocusMs: 0,
			todayRounds: 0,
			now: Date.now(),
		};
	}

	function nextTime() {
		// strictly increasing updatedAt, like a real store
		const now = state.clock();
		state.lastTime = Math.max(now, (state.lastTime ?? 0) + 1);
		return state.lastTime;
	}

	function newId(prefix) {
		state.seq += 1;
		return `${prefix}${state.seq.toString(36).padStart(6, "0")}`;
	}

	function send(res, status, body) {
		if (body === undefined) {
			res.writeHead(status);
			res.end();
			return;
		}
		const data = JSON.stringify(body);
		res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
		res.end(data);
	}
	const err = (res, status, code, message) => send(res, status, { error: { code, message } });

	function applyInput(note, input) {
		const t = nextTime();
		for (const k of ["kind", "title", "color", "urgent", "pinned", "done", "priority", "onDesktop", "archived"]) {
			if (input[k] !== undefined) note[k] = input[k];
		}
		if (input.text !== undefined) note.text = String(input.text);
		if (input.appendText !== undefined) note.text = note.text ? `${note.text}\n${input.appendText}` : String(input.appendText);
		if (input.listId !== undefined) note.listId = input.listId === "" ? null : input.listId;
		if (input.tagIds !== undefined) note.tagIds = [...input.tagIds];
		if (input.dueAt !== undefined) note.dueAt = input.dueAt > 0 ? input.dueAt : null;
		if (input.reminderAt !== undefined) note.reminderAt = input.reminderAt > 0 ? input.reminderAt : null;
		note.html = note.text;
		note.updatedAt = t;
		return note;
	}

	function makeNote(input) {
		const t = nextTime();
		const note = {
			id: newId("n"),
			kind: "quick",
			title: "",
			text: "",
			html: "",
			color: "yellow",
			urgent: false,
			pinned: false,
			done: false,
			priority: 0,
			listId: null,
			tagIds: [],
			dueAt: null,
			reminderAt: null,
			onDesktop: false,
			archived: false,
			deleted: false,
			createdAt: t,
			updatedAt: t,
		};
		applyInput(note, input);
		note.createdAt = note.updatedAt;
		state.notes.set(note.id, note);
		return note;
	}

	async function readBody(req) {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const raw = Buffer.concat(chunks).toString("utf8");
		if (!raw) return {};
		return JSON.parse(raw);
	}

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const record = {
			method: req.method,
			path: url.pathname,
			query: url.search,
			headers: { ...req.headers },
			rawHeaderNames: req.rawHeaders.filter((_, i) => i % 2 === 0),
			at: Date.now(),
		};
		state.requests.push(record);
		if (opts.log) appendFileSync(opts.log, JSON.stringify(record) + "\n");

		// Test-only admin routes (simulate the user in the Spuntly window).
		if (url.pathname.startsWith("/__admin/")) return admin(url, req, res);

		if (req.headers.origin !== undefined) return err(res, 403, "forbidden", "Origin header not allowed");
		const host = req.headers.host ?? "";
		if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return err(res, 403, "forbidden", "Bad Host");

		const parts = url.pathname.split("/").filter(Boolean); // ["v1", ...]
		if (parts[0] !== "v1") return err(res, 404, "not_found", "Not found");
		const route = parts.slice(1);
		const method = req.method;

		if (method === "GET" && route[0] === "health" && route.length === 1) {
			return send(res, 200, { ok: true, app: "Spuntly", version: "0.3.9" });
		}
		if (method === "GET" && route[0] === "pair" && route.length === 2) {
			const p = state.pairs.get(route[1]);
			if (!p || p.status === "pending") return err(res, 404, "not_found", "Not yet");
			if (p.status === "refused") {
				state.pairs.delete(route[1]);
				return err(res, 410, "refused", "Refused");
			}
			state.pairs.delete(route[1]); // delivered once
			return send(res, 200, { token: p.token, app: p.app, port });
		}

		const auth = req.headers.authorization ?? "";
		if (auth !== `Bearer ${state.token}` && !(state.extraTokens ?? []).some((t) => auth === `Bearer ${t}`)) {
			return err(res, 401, "unauthorized", "Missing or bad token");
		}
		if (state.locked) return err(res, 423, "locked", "Spuntly is locked");

		let body = {};
		if (method === "POST" || method === "PATCH") {
			try {
				body = await readBody(req);
			} catch {
				return err(res, 400, "invalid", "Bad JSON");
			}
		}

		if (route[0] === "notes") {
			if (route.length === 1 && method === "GET") {
				const q = url.searchParams;
				let list = [...state.notes.values()];
				if (q.get("includeDeleted") !== "true") list = list.filter((n) => !n.deleted);
				if (q.get("listId")) list = list.filter((n) => n.listId === q.get("listId"));
				if (q.get("tagId")) list = list.filter((n) => n.tagIds.includes(q.get("tagId")));
				if (q.get("kind")) list = list.filter((n) => n.kind === q.get("kind"));
				if (q.get("updatedSince")) list = list.filter((n) => n.updatedAt > Number(q.get("updatedSince")));
				list.sort((a, b) => b.updatedAt - a.updatedAt);
				const limit = Math.min(Number(q.get("limit") ?? 200), 1000);
				const offset = Number(q.get("offset") ?? 0);
				return send(res, 200, list.slice(offset, offset + limit));
			}
			if (route.length === 1 && method === "POST") {
				if (body.listId && !state.lists.some((l) => l.id === body.listId)) return err(res, 400, "invalid", "Unknown list");
				return send(res, 201, makeNote(body));
			}
			const note = state.notes.get(route[1]);
			if (!note) return err(res, 404, "not_found", "No such note");
			if (route.length === 2 && method === "GET") return send(res, 200, note);
			if (route.length === 2 && method === "PATCH") {
				if (note.deleted) return err(res, 404, "not_found", "No such note");
				return send(res, 200, applyInput(note, body));
			}
			if (route.length === 2 && method === "DELETE") {
				note.deleted = true;
				note.updatedAt = nextTime();
				return send(res, 204);
			}
			if (route.length === 3 && route[2] === "show" && method === "POST") {
				note.onDesktop = true;
				return send(res, 204);
			}
		}
		if (route[0] === "lists" && route.length === 1) {
			if (method === "GET") return send(res, 200, state.lists);
			if (method === "POST") {
				if (!body.name) return err(res, 400, "invalid", "name required");
				const list = { id: newId("l"), name: body.name, color: body.color ?? "blue", icon: body.icon ?? "" };
				state.lists.push(list);
				return send(res, 201, list);
			}
		}
		if (route[0] === "tags" && route.length === 1 && method === "GET") return send(res, 200, state.tags);
		if (route[0] === "focus") {
			if (route.length === 1 && method === "GET") return send(res, 200, { ...state.focus, now: Date.now() });
			if (!state.focusEnabled) return err(res, 403, "forbidden", "Focus sessions are disabled");
			if (route[1] === "start" && method === "POST") {
				const minutes = body.minutes ?? 25;
				if (!(minutes >= 1 && minutes <= 180)) return err(res, 400, "invalid", "minutes");
				if ((body.intention ?? "").length > 200) return err(res, 400, "invalid", "intention");
				state.focus = {
					...idleFocus(),
					running: true,
					phase: "focus",
					plannedMs: minutes * 60000,
					remainingMs: minutes * 60000,
					phaseEndsAt: Date.now() + minutes * 60000,
					intention: body.intention ?? "",
				};
				return send(res, 200, state.focus);
			}
			if (["stop", "pause", "resume"].includes(route[1]) && method === "POST") {
				if (route[1] === "stop") state.focus = idleFocus();
				else state.focus.paused = route[1] === "pause";
				return send(res, 200, state.focus);
			}
		}
		return err(res, 404, "not_found", "Not found");
	});

	async function admin(url, req, res) {
		const parts = url.pathname.split("/").filter(Boolean); // ["__admin", action, arg]
		const action = parts[1];
		if (action === "approve" || action === "refuse") {
			const code = parts[2];
			const token = action === "approve" ? `paired-${code.slice(0, 6)}` : "";
			state.pairs.set(code, { status: action === "approve" ? "approved" : "refused", token, app: parts[3] ?? "obsidian" });
			if (action === "approve") {
				state.extraTokens = [...(state.extraTokens ?? []), token];
			}
			return send(res, 200, { ok: true, token });
		}
		if (action === "state") {
			return send(res, 200, {
				notes: [...state.notes.values()],
				lists: state.lists,
				tags: state.tags,
				focus: state.focus,
			});
		}
		if (action === "requests") return send(res, 200, state.requests);
		if (action === "seed" && req.method === "POST") {
			const body = await readBody(req);
			for (const tag of body.tags ?? []) state.tags.push(tag);
			const created = (body.notes ?? []).map((n) => makeNote(n));
			return send(res, 200, { created });
		}
		if (action === "patch" && req.method === "POST") {
			const body = await readBody(req);
			const note = state.notes.get(parts[2]);
			if (!note) return err(res, 404, "not_found", "No such note");
			if (body.deleted) {
				note.deleted = true;
				note.updatedAt = nextTime();
			}
			return send(res, 200, applyInput(note, body));
		}
		return err(res, 404, "not_found", "admin");
	}

	return {
		state,
		server,
		get port() {
			return port;
		},
		listen() {
			return new Promise((resolve) => {
				server.listen(port, "127.0.0.1", () => {
					port = server.address().port;
					resolve(port);
				});
			});
		},
		close() {
			return new Promise((resolve) => server.close(() => resolve()));
		},
		/** Simulates the user pressing Connect / Not now in Spuntly. */
		approvePair(code) {
			const token = `paired-${code.slice(0, 6)}`;
			state.pairs.set(code, { status: "approved", token, app: "obsidian" });
			state.extraTokens = [...(state.extraTokens ?? []), token];
			return token;
		},
		refusePair(code) {
			state.pairs.set(code, { status: "refused" });
		},
		addTag(name) {
			const tag = { id: newId("t"), name, color: "green" };
			state.tags.push(tag);
			return tag;
		},
		seedNote(input) {
			return makeNote(input);
		},
		/** Changes a note as if the user did it in Spuntly. */
		userEdit(id, input) {
			return applyInput(state.notes.get(id), input);
		},
		userDelete(id) {
			const n = state.notes.get(id);
			n.deleted = true;
			n.updatedAt = nextTime();
		},
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const arg = (name, dflt) => {
		const i = process.argv.indexOf(`--${name}`);
		return i >= 0 ? process.argv[i + 1] : dflt;
	};
	const fake = createFakeSpuntly({
		port: Number(arg("port", "47321")),
		token: arg("token", "secret"),
		log: arg("log", undefined),
	});
	const p = await fake.listen();
	fake.addTag("obsidian");
	console.log(`fake Spuntly listening on 127.0.0.1:${p}`);
}
