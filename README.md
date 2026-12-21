# Spuntly

Your tasks with a date become [Spuntly](https://spuntly.com) reminders. Spuntly rings them on time even when Obsidian is closed, because it runs in the tray. Notes you tag in Spuntly land in today's daily note.

**You need the Spuntly app for Windows or Mac, on the same computer.** It's free and works without an account. [Get Spuntly for Windows](https://apps.microsoft.com/detail/9NHV4BRTW17K?cid=obsidian) · [Spuntly for Mac](https://spuntly.com/?ref=obsidian)

The plugin is desktop only.

## What it does

### Dated tasks become reminders

Every open task with a date (`- [ ] ...`) becomes a Spuntly note with a reminder. The note has the task text as its title, the due date and reminder time, and a link back to the note in Obsidian. Notes go to a Spuntly list called «Obsidian»; you can pick another list in the settings, and the list is created if it doesn't exist.

The two stay in step:

- Check the task in Obsidian, and the note is done in Spuntly.
- Mark the note done in Spuntly, and the task is checked in your note (with a `✅` done date when the task uses the Tasks format).
- Change the date or the text of the task, and the Spuntly note follows.
- Delete the task, and its Spuntly note moves to Spuntly's trash, where you can restore it.
- Rename or move the note, and the reminders stay the same: no duplicates.

The plugin only ever changes notes it created itself. Notes you wrote in Spuntly are never touched. If you delete one of the plugin's notes in Spuntly, it isn't created again.

You can limit the sync to some folders, skip others, and ignore tasks dated before today (on by default).

### Tagged Spuntly notes go to the daily note

Tag a note in Spuntly with `obsidian` (you can change the tag) and it's added to today's daily note, under a `## Spuntly` heading. Each note is added once. The plugin uses the folder, date format and template of the core Daily notes plugin, and creates today's note if it doesn't exist yet.

### Commands

- **Sync now**
- **Send current line to Spuntly**: the line under the cursor becomes a Spuntly note. A task keeps its date and stays in sync.
- **New Spuntly note from selection**: the first line is the title, the rest is the text.
- **Start a focus session**: starts a Spuntly focus session, with the current line or selection as the intention.

No command has a default hotkey; you can set your own in Settings › Hotkeys.

The status bar shows whether Spuntly is connected. Click it to sync.

## Supported date formats

| Format | Example | Used as |
| --- | --- | --- |
| Tasks plugin, due | `📅 2026-12-24` (also `📆`, `🗓️`) | due date and reminder |
| Tasks plugin, scheduled | `⏳ 2026-12-20` (also `⌛`) | reminder date |
| Tasks plugin, start | `🛫 2026-12-01` | ignored |
| Time | `⏰ 10:30`, `⏰ 2:15 pm` | reminder time |
| Reminder plugin | `(@2026-12-24 10:30)`, `(@2026-12-24)` | reminder date and time |
| Reminder with the Tasks emoji | `⏰ 2026-12-24 10:30` | reminder date and time |
| Kanban | `@{2026-12-24}` `@@{10:30}` | reminder date and time |
| Dataview fields | `[due:: 2026-12-24]`, `[scheduled:: 2026-12-20]`, `(due:: 2026-12-24T10:30)` | as above |
| todo.txt | `due:2026-12-24` | due date |

When a task has a date but no time, the reminder rings at the default time (09:00, you can change it). With both a scheduled and a due date, the reminder rings on the scheduled date and the note's due date is the due date. Dates, times, priorities, recurrence and other Tasks metadata are removed from the title. Tasks inside code blocks and front matter are ignored. Recurring tasks are not repeated by Spuntly: when Spuntly checks a recurring task, the Tasks plugin doesn't create the next occurrence.

## Connect

1. Install and open Spuntly on this computer.
2. In Obsidian, open Settings › Spuntly and select **Connect**.
3. Spuntly asks whether to connect this vault. Choose **Connect**.

That's it: no account and no token to copy. Spuntly turns on its local connection and gives this plugin its own key, which you can revoke in Spuntly › Settings › Integrations › Connected programs.

If the button doesn't work, copy a token from Spuntly › Settings › Integrations and paste it in the **Token** field.

When Spuntly is closed, the plugin waits quietly and syncs again when Spuntly is back. It syncs when Obsidian starts, a few seconds after you edit a note, and every 2 minutes (you can change it).

## Privacy and network use

- The plugin talks **only to the Spuntly app on this computer**, at `http://127.0.0.1:47321` (the port can be changed). It never connects to the internet.
- It sends no usage data and has no telemetry.
- No account is needed, neither for Spuntly on the computer nor for the plugin.
- The connection key is kept in Obsidian's secret storage where available (Obsidian 1.11.4 or later), otherwise in the plugin's settings file. The links between tasks and Spuntly notes are kept in the plugin's settings file, per computer.
- The only links that open outside Obsidian are the ones you click: «Get Spuntly», and `spuntly://` links, which open the Spuntly app.

## Development

```sh
npm install
npm run build   # main.js
npm test        # vitest, against a fake Spuntly server
npm run lint    # eslint-plugin-obsidianmd
```

`e2e/run.mjs` runs the built plugin inside a real Obsidian (Linux AppImage under `xvfb-run`, driven over the Chrome DevTools protocol with Playwright) against the same fake Spuntly server, and saves screenshots.

The local API the plugin uses is described in Spuntly's developer notes. Spuntly refuses any request that carries an `Origin` header, so the plugin calls it through Node's `http` module (that's why the plugin is desktop only).

## License

MIT
