// Runs the built plugin inside a real Obsidian (AppImage, under xvfb) against the fake
// Spuntly server, and takes screenshots. Dev tool, not part of the plugin.
//
//   node e2e/run.mjs --obsidian /path/to/squashfs-root/obsidian --work /tmp/obsidian-e2e --playwright /path/to/playwright
//
// Needs: xvfb-run, the plugin built (main.js), Playwright (only its CDP client is used).
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeSpuntly } from "../test/fake-spuntly.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const arg = (name, dflt) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : dflt;
};
const obsidianBin = arg("obsidian", "/home/user/dl-obsidian/squashfs-root/obsidian");
const work = resolve(arg("work", "/home/user/obsidian-e2e/run"));
const playwrightPath = arg("playwright", "/opt/node22/lib/node_modules/playwright");
const PORT = Number(arg("port", "47321"));
const CDP = Number(arg("cdp", "9333"));
const { chromium } = createRequire(import.meta.url)(playwrightPath);

const out = join(work, "out");
const vault = join(work, "Spuntly test vault");
const config = join(work, "config");
const bin = join(work, "bin");
rmSync(work, { recursive: true, force: true });
for (const d of [out, vault, config, bin]) mkdirSync(d, { recursive: true });

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
	results.push({ name, ok, detail });
	log(ok ? "PASS" : "FAIL", name, detail);
};

// ---------- fake Spuntly ----------
const fake = createFakeSpuntly({ port: PORT, token: "master-secret", log: join(out, "requests.jsonl") });
await fake.listen();
const tag = fake.addTag("obsidian");
fake.seedNote({ title: "Idea from Spuntly", text: "Tagged «obsidian» in Spuntly\nsecond line", tagIds: [tag.id] });
const untouched = fake.seedNote({ title: "A note written in Spuntly", text: "never touched by the plugin" });
log("fake Spuntly on", PORT);

// ---------- vault ----------
const today = new Date();
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const plus = (n) => ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() + n));
const files = {
	"Tasks.md": [
		"# This week",
		"",
		`- [ ] Pay rent 📅 ${plus(3)}`,
		`- [ ] Call the plumber (@${plus(1)} 14:30)`,
		`- [ ] Renew passport [due:: ${plus(25)}] ⏰ 10:00`,
		`- [ ] Old thing 📅 ${plus(-20)}`,
		"- [ ] Without a date",
		`- [x] Already done 📅 ${plus(2)}`,
		`- [ ] Buy a gift ⏳ ${plus(2)} 📅 ${plus(4)} ^gift`,
		"",
	].join("\n"),
	"Projects/Website.md": `# Website\n\n- [ ] Send the draft to Anna 📅 ${plus(5)} ⏰ 16:00\n- [ ] Not dated either\n`,
	"Templates/Daily.md": "# {{title}}\n\n## Plan\n\n",
	"Welcome.md": "Spuntly plugin test vault.\n\nPlain line for the «send current line» command\n",
};
for (const [p, c] of Object.entries(files)) {
	mkdirSync(dirname(join(vault, p)), { recursive: true });
	writeFileSync(join(vault, p), c);
}
const obs = join(vault, ".obsidian");
const pluginDir = join(obs, "plugins", "spuntly");
mkdirSync(pluginDir, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"]) copyFileSync(join(root, f), join(pluginDir, f));
writeFileSync(join(obs, "community-plugins.json"), JSON.stringify(["spuntly"]));
writeFileSync(join(obs, "daily-notes.json"), JSON.stringify({ folder: "Daily", format: "YYYY-MM-DD", template: "Templates/Daily" }));
writeFileSync(
	join(obs, "core-plugins.json"),
	JSON.stringify({ "file-explorer": true, "daily-notes": true, "command-palette": true, "global-search": true }),
);
writeFileSync(join(obs, "app.json"), JSON.stringify({ promptDelete: false }));
mkdirSync(join(config, "obsidian"), { recursive: true });
writeFileSync(
	join(config, "obsidian", "obsidian.json"),
	JSON.stringify({ vaults: { e2e0000000000001: { path: vault, ts: Date.now(), open: true } }, updateDisabled: true }),
);
copyFileSync(join(here, "fake-xdg-open.sh"), join(bin, "xdg-open"));

// ---------- launch Obsidian ----------
const env = {
	...process.env,
	XDG_CONFIG_HOME: config,
	PATH: `${bin}:${process.env.PATH}`,
	SPUNTLY_E2E_OUT: out,
	SPUNTLY_E2E_PORT: String(PORT),
};
const child = spawn(
	"xvfb-run",
	["-a", "-s", "-screen 0 1440x900x24", obsidianBin, "--no-sandbox", `--remote-debugging-port=${CDP}`],
	{ env, stdio: ["ignore", "pipe", "pipe"], detached: true },
);
const appLog = [];
child.stdout.on("data", (d) => appLog.push(String(d)));
child.stderr.on("data", (d) => appLog.push(String(d)));


/** Obsidian 1.15 opens settings in a popout window (an about:blank page): returns that page. */
async function openSpuntlySettings(page) {
	await page.evaluate(() => {
		window.app.setting.open();
		window.app.setting.openTabById("spuntly");
	});
	for (let i = 0; i < 20; i++) {
		await sleep(500);
		for (const ctx of browser.contexts())
			for (const p of ctx.pages()) {
				if (p === page) continue;
				if (await p.locator(".spuntly-status").count().catch(() => 0)) {
					await p.setViewportSize({ width: 1100, height: 800 }).catch(() => undefined);
					return p;
				}
			}
		if (await page.locator(".spuntly-status").count()) return page;
	}
	throw new Error("settings window with the Spuntly tab not found");
}

let browser;
async function cleanup() {
	try {
		await browser?.close();
	} catch {
		/* ignore */
	}
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		/* ignore */
	}
	writeFileSync(join(out, "obsidian-stdout.log"), appLog.join(""));
	await fake.close();
}

try {
	for (let i = 0; i < 60; i++) {
		try {
			browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
			break;
		} catch {
			await sleep(1000);
		}
	}
	if (!browser) throw new Error("could not connect over CDP");
	let page;
	for (let i = 0; i < 60 && !page; i++) {
		for (const ctx of browser.contexts())
			for (const p of ctx.pages()) if (p.url().includes("index.html")) page = p;
		if (!page) await sleep(1000);
	}
	if (!page) throw new Error("no vault window; pages: " + browser.contexts().flatMap((c) => c.pages().map((p) => p.url())));
	const consoleLines = [];
	page.on("console", (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
	await page.evaluate(() => console.debug("e2e console probe"));
	await page.setViewportSize({ width: 1440, height: 900 }).catch(() => undefined);
	await page.waitForFunction(() => window.app?.workspace?.layoutReady === true, null, { timeout: 60000 });
	log("vault open");
	await sleep(1500);
	await page.screenshot({ path: join(out, "00-vault-opened.png") });

	// Restricted mode / trust prompt
	const trust = page.getByText(/Trust author and enable plugins/i);
	if (await trust.count()) {
		log("trust prompt shown: clicking");
		await page.screenshot({ path: join(out, "01-trust-prompt.png") });
		await trust.first().click();
		await sleep(1500);
	}
	const loaded = async () => page.evaluate(() => !!window.app.plugins.plugins["spuntly"]);
	if (!(await loaded())) {
		log("plugin not loaded yet: turning restricted mode off and enabling it through the app");
		await page.evaluate(async () => {
			window.app.plugins.setEnable?.(true);
			await window.app.plugins.enablePluginAndSave?.("spuntly");
		});
		await sleep(2000);
	}
	check("plugin loaded in Obsidian", await loaded());
	// close any modal left
	await page.keyboard.press("Escape").catch(() => undefined);

	const statusText = () =>
		page.evaluate(() => document.querySelector(".spuntly-statusbar")?.textContent ?? "(no status bar item)");
	check("status bar says not connected", (await statusText()) === "Spuntly not connected", await statusText());
	check("no request before connecting has a token", fake.state.requests.every((r) => !r.headers.authorization));

	// ---------- settings + pairing ----------
	let sp = await openSpuntlySettings(page);
	await sleep(1500);
	await sp.screenshot({ path: join(out, "02-settings-not-connected.png") });
	const statusDesc = () => sp.locator(".spuntly-status .setting-item-description").textContent();
	check("settings status: running but not connected", /not connected yet/u.test((await statusDesc()) ?? ""), await statusDesc());

	await sp.getByRole("button", { name: "Connect", exact: true }).click();
	log("clicked Connect");
	await sleep(500);
	await sp.screenshot({ path: join(out, "03-settings-waiting.png") });
	await page.waitForFunction(() => !!window.app.plugins.plugins["spuntly"].settings.token, null, { timeout: 30000 });
	await sleep(2000);
	const opened = existsSync(join(out, "opened-urls.txt")) ? readFileSync(join(out, "opened-urls.txt"), "utf8") : "";
	check("Obsidian opened spuntly://collega/obsidian/<32 chars>", /^spuntly:\/\/collega\/obsidian\/[A-Za-z0-9]{32}$/mu.test(opened), opened.trim());
	await sp.screenshot({ path: join(out, "04-settings-connected.png") });
	check("settings status: connected", /Connected to Spuntly 0\.3\.9/u.test((await statusDesc()) ?? ""), await statusDesc());
	const token = await page.evaluate(() => window.app.plugins.plugins["spuntly"].settings.token);
	check("token from pairing saved", token.startsWith("paired-"), token);
	await sleep(500);
	const dataJson = readFileSync(join(pluginDir, "data.json"), "utf8");
	const secret = await page.evaluate(() => (window.app.secretStorage ? window.app.secretStorage.getSecret("spuntly-token") : "(no secretStorage)"));
	check("token kept in Obsidian's secret storage, not in data.json", !dataJson.includes(token) && secret === token, `secret=${secret}`);
	const parsed = JSON.parse(dataJson);
	check("per-device state in data.json", Object.keys(parsed.devices ?? {}).length === 1 && parsed.settings && parsed.settings.token === undefined, Object.keys(parsed).join(","));

	// scroll to show the rest of the settings
	await sp.evaluate(() => document.querySelector(".spuntly-status")?.closest(".vertical-tab-content, .setting-page, .modal-content")?.scrollBy(0, 600));
	await sp.locator(".setting-item-heading", { hasText: "Tasks to reminders" }).scrollIntoViewIfNeeded();
	await sleep(500);
	await sp.screenshot({ path: join(out, "05-settings-tasks-section.png") });
	await sp.locator(".setting-item", { hasText: "This plugin talks only" }).scrollIntoViewIfNeeded();
	await sleep(500);
	await sp.screenshot({ path: join(out, "06-settings-bottom.png") });
	await page.evaluate(() => window.app.setting.close());

	// ---------- first sync (triggered by pairing) ----------
	const live = () => [...fake.state.notes.values()].filter((n) => !n.deleted);
	for (let i = 0; i < 20 && live().length < 7; i++) await sleep(500);
	await sleep(1500);
	const titles = live().map((n) => n.title).sort();
	check(
		"tasks → Spuntly notes",
		JSON.stringify(titles) ===
			JSON.stringify(
				[
					"A note written in Spuntly",
					"Buy a gift",
					"Call the plumber",
					"Idea from Spuntly",
					"Pay rent",
					"Renew passport",
					"Send the draft to Anna",
				].sort(),
			),
		titles.join(" | "),
	);
	const list = fake.state.lists.find((l) => l.name === "Obsidian");
	check("list «Obsidian» created", !!list);
	const plumber = live().find((n) => n.title === "Call the plumber");
	const expPlumber = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 14, 30).getTime();
	check("reminder time from (@date time)", plumber?.reminderAt === expPlumber, `${plumber?.reminderAt} vs ${expPlumber}`);
	const rent = live().find((n) => n.title === "Pay rent");
	check("note text links back to Obsidian", rent?.text === `Tasks.md\nobsidian://open?vault=Spuntly%20test%20vault&file=Tasks.md`, rent?.text);
	const dailyPath = `Daily/${ymd(today)}.md`;
	const daily = await page.evaluate(async (p) => {
		const f = window.app.vault.getFileByPath(p);
		return f ? window.app.vault.read(f) : null;
	}, dailyPath);
	check("daily note created from template with the tagged note", !!daily && daily.startsWith(`# ${ymd(today)}\n\n## Plan`) && daily.includes("## Spuntly\n- Idea from Spuntly [↗](spuntly://note/"), JSON.stringify(daily));
	await page.evaluate(async (p) => {
		await window.app.workspace.getLeaf(false).openFile(window.app.vault.getFileByPath(p));
	}, dailyPath);
	await sleep(1500);
	await page.screenshot({ path: join(out, "07-daily-note.png") });
	// a second tagged note while the daily note is open in the editor
	fake.seedNote({ title: "Second idea", text: "", tagIds: [tag.id] });
	await page.evaluate(() => window.app.commands.executeCommandById("spuntly:sync-now"));
	await sleep(2500);
	await page.screenshot({ path: join(out, "07b-daily-note-second-import.png") });
	const daily2 = await page.evaluate(async (p) => {
		await new Promise((r) => setTimeout(r, 2500)); // editor autosave
		return window.app.vault.read(window.app.vault.getFileByPath(p));
	}, dailyPath);
	check("second import into the open daily note, once, same section", (daily2.match(/## Spuntly/gu) ?? []).length === 1 && /second line\n- Second idea \[↗\]/u.test(daily2), JSON.stringify(daily2));

	// ---------- done in Spuntly → checked in Obsidian ----------
	await page.evaluate(async () => {
		await window.app.workspace.getLeaf(false).openFile(window.app.vault.getFileByPath("Tasks.md"));
	});
	await sleep(1000);
	await page.screenshot({ path: join(out, "08-tasks-before.png") });
	fake.userEdit(rent.id, { done: true });
	await page.evaluate(() => window.app.commands.executeCommandById("spuntly:sync-now"));
	await sleep(2500);
	const tasksAfter = await page.evaluate(() => window.app.vault.read(window.app.vault.getFileByPath("Tasks.md")));
	check("done in Spuntly → checked in the file", new RegExp(`- \\[x\\] Pay rent 📅 ${plus(3)} ✅ ${ymd(today)}`, "u").test(tasksAfter), tasksAfter.split("\n")[2]);
	await page.screenshot({ path: join(out, "09-done-from-spuntly.png") });

	// ---------- checked in Obsidian → done in Spuntly (edit through the editor) ----------
	await page.evaluate(() => {
		const editor = window.app.workspace.activeEditor?.editor;
		const lines = editor.getValue().split("\n");
		const i = lines.findIndex((l) => l.includes("Call the plumber"));
		editor.setLine(i, lines[i].replace("- [ ]", "- [x]"));
	});
	for (let i = 0; i < 30 && !fake.state.notes.get(plumber.id).done; i++) await sleep(500);
	check("checked in Obsidian → done in Spuntly (via modify + debounce)", fake.state.notes.get(plumber.id).done === true);

	// ---------- task deleted → trash ----------
	const passport = live().find((n) => n.title === "Renew passport");
	await page.evaluate(async () => {
		const f = window.app.vault.getFileByPath("Tasks.md");
		await window.app.vault.process(f, (d) => d.split("\n").filter((l) => !l.includes("Renew passport")).join("\n"));
	});
	for (let i = 0; i < 30 && !fake.state.notes.get(passport.id).deleted; i++) await sleep(500);
	check("task deleted → note in Spuntly's trash", fake.state.notes.get(passport.id).deleted === true);
	check("note not created by the plugin untouched", !fake.state.notes.get(untouched.id).deleted && fake.state.requests.every((r) => !r.path.includes(untouched.id)));

	// ---------- rename → same notes, no duplicates ----------
	const before = live().length;
	const anna = live().find((n) => n.title === "Send the draft to Anna");
	await page.evaluate(async () => {
		await window.app.fileManager.renameFile(window.app.vault.getFileByPath("Projects/Website.md"), "Projects/Website 2027.md");
	});
	await sleep(6000);
	check("rename → no duplicates, link updated", live().length === before && fake.state.notes.get(anna.id).text.includes("file=Projects%2FWebsite%202027.md"), fake.state.notes.get(anna.id).text);

	// ---------- commands ----------
	await page.evaluate(async () => {
		await window.app.workspace.getLeaf(false).openFile(window.app.vault.getFileByPath("Welcome.md"));
	});
	await sleep(800);
	await page.evaluate(() => {
		const editor = window.app.workspace.activeEditor.editor;
		editor.setCursor({ line: 2, ch: 3 });
	});
	await page.evaluate(() => window.app.commands.executeCommandById("spuntly:send-current-line"));
	await sleep(1500);
	check("command: send current line", live().some((n) => n.title === "Plain line for the «send current line» command"));
	await page.screenshot({ path: join(out, "10-send-line-notice.png") });

	await page.evaluate(() => {
		const editor = window.app.workspace.activeEditor.editor;
		editor.setSelection({ line: 0, ch: 0 }, { line: 2, ch: 10 });
	});
	await page.evaluate(() => window.app.commands.executeCommandById("spuntly:note-from-selection"));
	await sleep(1500);
	check("command: new note from selection", live().some((n) => n.title === "Spuntly plugin test vault." && n.kind === "long"));

	await page.evaluate(() => window.app.commands.executeCommandById("spuntly:start-focus-session"));
	await sleep(1500);
	check("command: start a focus session", fake.state.focus.running === true && fake.state.focus.plannedMs === 25 * 60000, JSON.stringify(fake.state.focus));
	await page.screenshot({ path: join(out, "11-focus-notice.png") });

	// command palette shows our commands
	await page.evaluate(() => window.app.commands.executeCommandById("command-palette:open"));
	await sleep(500);
	await page.keyboard.type("Spuntly");
	await sleep(800);
	await page.screenshot({ path: join(out, "12-command-palette.png") });
	await page.keyboard.press("Escape");

	// ---------- Spuntly closed: quiet ----------
	await fake.close();
	await page.evaluate(() => window.app.plugins.plugins["spuntly"].sync(false));
	await sleep(1500);
	const noticesQuiet = await page.evaluate(() => document.querySelectorAll(".notice").length);
	check("Spuntly closed: status bar offline", (await statusText()) === "Spuntly offline", await statusText());
	await page.screenshot({ path: join(out, "13-offline-statusbar.png") });
	sp = await openSpuntlySettings(page);
	await sleep(1500);
	await sp.screenshot({ path: join(out, "14-settings-offline-get-spuntly.png") });
	const getVisible = await sp.getByRole("button", { name: "Get Spuntly" }).isVisible();
	check("«Get Spuntly» shown when the health check fails", getVisible);
	await page.evaluate(() => window.app.setting.close());
	log("notices visible after background sync while offline:", noticesQuiet);
	await fake.listen();

	// ---------- Italian ----------
	await page.evaluate(() => {
		window.localStorage.setItem("language", "it");
	});
	await page.evaluate(() => window.app.commands.executeCommandById("app:reload"));
	await sleep(4000);
	browser.contexts().forEach((c) => c.pages().forEach((p) => p.url().includes("index.html") && (page = p)));
	await page.waitForFunction(() => window.app?.workspace?.layoutReady === true, null, { timeout: 60000 });
	await sleep(2000);
	sp = await openSpuntlySettings(page);
	await sleep(1500);
	await sp.screenshot({ path: join(out, "15-settings-italian.png") });
	const itText = await sp.locator("body").textContent();
	check("Italian UI when Obsidian is in Italian", /Collega Spuntly/u.test(itText ?? ""));
	await page.evaluate(() => window.app.setting.close());
	await page.evaluate(() => window.localStorage.removeItem("language"));

	// ---------- headers of every request ----------
	const reqs = readFileSync(join(out, "requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const api = reqs.filter((r) => r.path.startsWith("/v1/"));
	check(
		`every request from Obsidian (${api.length}): no Origin, Host 127.0.0.1:${PORT}`,
		api.length > 0 && api.every((r) => r.headers.origin === undefined && r.headers.host === `127.0.0.1:${PORT}`),
		JSON.stringify([...new Set(api.map((r) => r.headers["user-agent"] ?? "(no UA)"))]),
	);
	const routes = [...new Set(api.map((r) => `${r.method} ${r.path.replace(/\/n[0-9a-z]{6}$/u, "/:id").replace(/pair\/.*/u, "pair/:code")}`))].sort();
	log("routes used:", routes.join(", "));
	writeFileSync(join(out, "console.log"), consoleLines.join("\n"));
	const noisy = consoleLines.filter((l) => /spuntly/iu.test(l));
	check("console capture works (probe seen)", consoleLines.some((l) => l.includes("e2e console probe")), `${consoleLines.length} lines`);
	check("no console output from the plugin", noisy.length === 0, noisy.slice(0, 5).join(" / "));
} catch (e) {
	log("ERROR", e?.stack ?? e);
	try {
		for (const ctx of browser?.contexts() ?? [])
			for (const p of ctx.pages())
				if (p.url().includes("index.html")) {
					await p.screenshot({ path: join(out, "zz-error.png") });
					writeFileSync(join(out, "zz-error-dom.html"), await p.content());
				}
	} catch {
		/* ignore */
	}
	results.push({ name: "run", ok: false, detail: String(e?.stack ?? e) });
} finally {
	writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
	await cleanup();
	const failed = results.filter((r) => !r.ok);
	log(`${results.length - failed.length}/${results.length} checks passed`);
	process.exit(failed.length ? 1 : 0);
}
