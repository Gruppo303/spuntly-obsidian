import { AbstractInputSuggest, App, ButtonComponent, Platform, PluginSettingTab, Setting } from "obsidian";
import { DEFAULT_PORT } from "./api";
import { fill } from "./i18n";
import type SpuntlyPlugin from "./main";

export interface SpuntlySettings {
	port: number;
	token: string;
	syncTasks: boolean;
	defaultTime: string;
	listName: string;
	includeFolders: string;
	excludeFolders: string;
	ignorePast: boolean;
	intervalMinutes: number;
	importTagged: boolean;
	tagName: string;
	heading: string;
	focusMinutes: number;
}

export const DEFAULT_SETTINGS: SpuntlySettings = {
	port: DEFAULT_PORT,
	token: "",
	syncTasks: true,
	defaultTime: "09:00",
	listName: "Obsidian",
	includeFolders: "",
	excludeFolders: "",
	ignorePast: true,
	intervalMinutes: 2,
	importTagged: true,
	tagName: "obsidian",
	heading: "## Spuntly",
	focusMinutes: 25,
};

export function getSpuntlyUrl(): string {
	return Platform.isWin
		? "https://apps.microsoft.com/detail/9NHV4BRTW17K?cid=obsidian"
		: "https://spuntly.com/?ref=obsidian";
}

class ListSuggest extends AbstractInputSuggest<string> {
	constructor(
		app: App,
		inputEl: HTMLInputElement,
		private readonly names: () => string[],
	) {
		super(app, inputEl);
	}

	protected getSuggestions(query: string): string[] {
		const q = query.toLowerCase();
		return this.names().filter((n) => n.toLowerCase().includes(q));
	}

	renderSuggestion(value: string, el: HTMLElement): void {
		el.setText(value);
	}
}

export class SpuntlySettingTab extends PluginSettingTab {
	private listNames: string[] = [];

	constructor(
		app: App,
		private readonly plugin: SpuntlyPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const t = this.plugin.t;
		const s = this.plugin.settings;
		containerEl.empty();

		// Connection
		new Setting(containerEl).setName(t.settingsConnection).setHeading();
		const status = new Setting(containerEl).setName(t.settingsStatus).setDesc(t.statusChecking);
		status.settingEl.addClass("spuntly-status");
		const getSpuntly = new Setting(containerEl)
			.setName(t.getSpuntlyName)
			.setDesc(t.getSpuntlyDesc)
			.addButton((b) =>
				b
					.setButtonText(t.getSpuntlyButton)
					.setCta()
					.onClick(() => {
						window.open(getSpuntlyUrl());
					}),
			);
		getSpuntly.settingEl.hide();

		let connectButton: ButtonComponent | null = null;
		const connect = new Setting(containerEl).setName(t.connectName).setDesc(t.connectDesc);
		connect.addButton((b) => {
			connectButton = b;
			b.setButtonText(this.plugin.pairing ? t.connectCancel : t.connectButton).onClick(async () => {
				if (this.plugin.pairing) {
					this.plugin.cancelPairing();
					return;
				}
				b.setButtonText(t.connectCancel);
				connect.setDesc(t.connectWaiting);
				await this.plugin.connect();
				this.display();
			});
			if (!this.plugin.pairing) b.setCta();
		});
		if (this.plugin.pairing) connect.setDesc(t.connectWaiting);

		new Setting(containerEl)
			.setName(t.tokenName)
			.setDesc(t.tokenDesc)
			.addText((text) => {
				text.inputEl.type = "password";
				text.setValue(s.token).onChange(async (v) => {
					s.token = v.trim();
					await this.plugin.saveSettings();
				});
			})
			.addExtraButton((b) =>
				b
					.setIcon("trash")
					.setTooltip(t.disconnectButton)
					.onClick(async () => {
						s.token = "";
						await this.plugin.saveSettings();
						this.display();
					}),
			);

		new Setting(containerEl)
			.setName(t.portName)
			.setDesc(t.portDesc)
			.addText((text) =>
				text.setPlaceholder(String(DEFAULT_PORT)).setValue(String(s.port)).onChange(async (v) => {
					const n = Number(v);
					s.port = Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
					await this.plugin.saveSettings();
				}),
			);

		// Tasks → reminders
		new Setting(containerEl).setName(t.settingsTasks).setHeading();
		new Setting(containerEl)
			.setName(t.syncTasksName)
			.setDesc(t.syncTasksDesc)
			.addToggle((tg) =>
				tg.setValue(s.syncTasks).onChange(async (v) => {
					s.syncTasks = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName(t.defaultTimeName)
			.setDesc(t.defaultTimeDesc)
			.addText((text) =>
				text.setPlaceholder("09:00").setValue(s.defaultTime).onChange(async (v) => {
					s.defaultTime = /^\s*\d{1,2}[:.]\d{2}\s*$/u.test(v) ? v.trim() : DEFAULT_SETTINGS.defaultTime;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName(t.listName)
			.setDesc(t.listDesc)
			.addText((text) => {
				text.setPlaceholder("Obsidian").setValue(s.listName).onChange(async (v) => {
					s.listName = v.trim() || DEFAULT_SETTINGS.listName;
					await this.plugin.saveSettings();
				});
				new ListSuggest(this.app, text.inputEl, () => this.listNames).onSelect((value) => {
					text.setValue(value);
					s.listName = value;
					void this.plugin.saveSettings();
				});
			});
		new Setting(containerEl)
			.setName(t.includeName)
			.setDesc(t.includeDesc)
			.addText((text) =>
				text.setValue(s.includeFolders).onChange(async (v) => {
					s.includeFolders = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName(t.excludeName)
			.setDesc(t.excludeDesc)
			.addText((text) =>
				text.setValue(s.excludeFolders).onChange(async (v) => {
					s.excludeFolders = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName(t.ignorePastName)
			.setDesc(t.ignorePastDesc)
			.addToggle((tg) =>
				tg.setValue(s.ignorePast).onChange(async (v) => {
					s.ignorePast = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName(t.intervalName)
			.setDesc(t.intervalDesc)
			.addSlider((sl) =>
				sl
					.setLimits(1, 30, 1)
					.setValue(s.intervalMinutes)
					.onChange(async (v) => {
						s.intervalMinutes = v;
						await this.plugin.saveSettings();
						this.plugin.restartInterval();
					}),
			);

		// Spuntly → daily note
		new Setting(containerEl).setName(t.settingsDaily).setHeading();
		new Setting(containerEl)
			.setName(t.importName)
			.setDesc(t.importDesc)
			.addToggle((tg) =>
				tg.setValue(s.importTagged).onChange(async (v) => {
					s.importTagged = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName(t.tagName)
			.setDesc(t.tagDesc)
			.addText((text) =>
				text.setPlaceholder("obsidian").setValue(s.tagName).onChange(async (v) => {
					s.tagName = v.trim().replace(/^#/u, "") || DEFAULT_SETTINGS.tagName;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName(t.headingName)
			.setDesc(t.headingDesc)
			.addText((text) =>
				text.setPlaceholder("## Spuntly").setValue(s.heading).onChange(async (v) => {
					s.heading = v.trim() || DEFAULT_SETTINGS.heading;
					await this.plugin.saveSettings();
				}),
			);

		// Focus
		new Setting(containerEl).setName(t.settingsFocus).setHeading();
		new Setting(containerEl)
			.setName(t.focusMinutesName)
			.setDesc(t.focusMinutesDesc)
			.addSlider((sl) =>
				sl
					.setLimits(5, 120, 5)
					.setValue(s.focusMinutes)
					.onChange(async (v) => {
						s.focusMinutes = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl).setName(t.settingsAbout).setHeading();
		new Setting(containerEl).setDesc(t.aboutDesc);

		// Status, filled in when the check returns.
		void this.plugin.checkConnection().then(async (state) => {
			const port = s.port;
			const version = this.plugin.appVersion;
			const text =
				state === "ok"
					? fill(t.statusConnected, { version })
					: state === "notConnected"
						? fill(t.statusNotConnected, { version })
						: state === "unauthorized"
							? t.statusUnauthorized
							: state === "locked"
								? t.statusLocked
								: fill(t.statusOffline, { port });
			status.setDesc(text);
			status.settingEl.toggleClass("spuntly-status-ok", state === "ok");
			if (state === "offline") getSpuntly.settingEl.show();
			if (state === "ok" && connectButton && !this.plugin.pairing) {
				connectButton.removeCta().setButtonText(t.reconnectButton);
			}
			if (state === "ok") {
				try {
					this.listNames = (await this.plugin.client.lists()).map((l) => l.name);
				} catch {
					this.listNames = [];
				}
			}
		});
	}
}
