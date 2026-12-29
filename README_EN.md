# Maban (码班 / codingBot)

> **A Foreman (frontier LLM) plans tasks, writes work orders, and reviews real diffs. Parallel Workers (cheap LLMs) write the code inside isolated Git worktrees.**  
> Local-first desktop AI coding workspace built with Electron, Node.js, and MCP.

[中文](README.md) | **English**

[![Website](https://img.shields.io/badge/Website-maban.opengg.site-9147ff.svg)](https://maban.opengg.site/)
[![Release](https://img.shields.io/github/v/release/Mars1314/codingBot?label=Release&color=09090b)](https://github.com/Mars1314/codingBot/releases/latest)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-10b981.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-2563eb.svg)](https://github.com/Mars1314/codingBot/releases/latest)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933.svg)](package.json)
[![Community](https://img.shields.io/badge/Community-opengg.site%2Fgroup-4f46e5.svg)](https://opengg.site/group/)
[![Discord](https://img.shields.io/badge/Discord-MarsTools-5865F2.svg?logo=discord&logoColor=white)](https://discord.gg/yjANWRfWHu)
[![LINUX DO](https://img.shields.io/badge/LINUX-DO-FFB003.svg)](https://linux.do/)

[Website](https://maban.opengg.site/) · [Download Windows Installer (`v1.2.2`)](https://github.com/Mars1314/codingBot/releases/latest) · [Try Demo (No API Key)](#try-parallel-dispatch-locally-no-api-key) · [Docs](docs/README.md) · [MCP Guide](docs/mcp-guide.md) · [Community](https://opengg.site/group/) · [Discord](https://discord.gg/yjANWRfWHu)

<p align="center">
  <img src="docs/screenshots/06-task-wide-1280.png" alt="Maban desktop workspace with task checklist and parallel workers" width="100%" />
</p>

## Real-World Eval Snapshot (2026-12-23)

Results from [`docs/eval/RESULT.md`](docs/eval/RESULT.md) across 6 real coding tasks (new page, bug fix, small refactor, multi-file rename, server API fix, finding two bugs):

| Setup | Pass Rate | Est. Cost / Task | Typical Time | Notes |
| --- | ---: | ---: | ---: | --- |
| **DeepSeek Foreman + DeepSeek Workers** (post-fix) | **6 / 6 (100%)** | **$0.023 – $0.046** (**$0.1987** total) | 36s – 96s\* | Estimated from public token pricing |
| **Opus Foreman + DeepSeek Workers** (spot check) | **2 / 2 (100%)** | **$0.49 – $0.75** | 41s – 74s | Dominated by ~20k uncached input tokens |

<sub>\* Task 5 initially spent 189s polling TIME_WAIT before a prompt tweak brought the rerun to 83s. Small sample (1 run per task); full details in <a href="docs/eval/RESULT.md">docs/eval/RESULT.md</a>.</sub>

<details>
<summary>More screenshots (task summary, approval prompt, model settings)</summary>
<br/>
<p align="center">
  <img src="docs/screenshots/02-task-done.png" alt="Task completion and per-model cost breakdown" width="48%" />
  <img src="docs/screenshots/04-approval-waiting.png" alt="Ask-every-time approval prompt" width="48%" />
</p>
<p align="center">
  <img src="docs/screenshots/09-settings.png" alt="Foreman and worker model settings" width="76%" />
</p>
</details>

---

> The repository slug (`codingBot`) and data directory (`.codingbot`) are preserved for backwards compatibility with existing installs.

## Why Maban?

Most coding agents burn expensive frontier-model tokens on every file read, typo fix, and test run — one single-threaded step at a time. Maban splits the job like a real engineering crew:

- **Crew Mode & Solo Mode**: In **Crew** mode, the frontier **Foreman** reads code, writes scoped work orders, dispatches **2–16 parallel workers** (`dispatch_batch` with `dependsOn` DAG ordering), and verifies real `git diff` + check commands before finishing. Switch to **Solo** mode anytime on the next turn.
- **Git Worktree Isolation & Safe Merge**: Every task on a Git repo runs in its own worktree, with one-click merge back to your branch (refuses dirty target trees and rolls back cleanly on conflict). Cross-worktree edits touching the same file trigger live conflict hints.
- **Built-in Browser Panel (Desktop)**: Split-view Chromium panel per task (sign-ins on public websites are shared by all tasks; localhost and intranet addresses keep separate cookies per task; camera/mic/geo denied). Foreman and workers can open pages, click, type, scroll, and capture screenshots (`Ctrl+2` / `Ctrl+1`). A moving cursor on the page shows what each step is for; after every step the model checks what changed and undoes mistakes. The model picks files and folders for upload controls itself, without the system file dialog, including controls inside cross-origin iframes and sites that use showOpenFilePicker (files in the work folder, the project and your chat attachments; files elsewhere only in Full access mode). Click "Take over" at the bottom of the panel to sign in or solve a captcha yourself while the AI pauses, then "Hand back".
- **Auto-Recovery on Network Drops**: Exponential backoff retry (`2s, 4s, 8s…` up to `30 min`) resumes inside the exact same session without re-dispatching finished workers.
- **Computer Use (Windows desktop app, off by default)**: Turn it on under **Settings → Computer use** and the Foreman and workers can operate desktop apps on this computer (Office / WPS, Notepad, File Explorer, chat and other clients): read a window through the Windows UI Automation tree, then click, type, select and press shortcuts by control ref, without moving the mouse when the control's own interface can do it; apps without readable controls get a screenshot and coordinate clicks. Every step tells the model what changed, and dialogs or menus that pop up come with their controls. A bar at the top of the screen shows what is happening; click "Stop" or press `Ctrl+Alt+Esc` to stop it at any time. Sending, deleting, paying and other irreversible steps ask you every time; Maban's own windows, command lines and password managers are off limits.
- **Office Documents**: The Foreman and workers can create PowerPoint (with native charts), Word and Excel files, edit existing ones, and read the headings, text, tables and formulas in pptx / docx / xlsx / PDF files. The desktop app renders documents to images with the Office or WPS installed on this computer, so the model can check the layout; the images also appear in the conversation. Scripts run in Maban's bundled Node, can only write to the task's working directory and cannot read the keys in the app data directory. No Python needed.
- **Human-in-the-Loop Permissions**: Three levels for worker edits & shell commands (`Ask every time`, `Auto-edit`, `Full access`).
- **Scheduled Tasks & Proactive Help**: Create scheduled tasks under **Settings → Schedules & proactive**: what to do each time and when it must be done by. Maban checks ahead of the deadline whether the task needs doing and whether it can be finished early, also takes a look when something related happens (new commits, a task in the project finishing, you coming back to the computer), runs with Full access and always continues in the same conversation; a run missed while Maban was closed is made up once at the next start. Tell the Foreman "every day from now on…" and it proposes one. **Proactive help** is off by default: when on, coming back after a while makes Maban look at what you are doing (window title and a screenshot) and at your projects, and suggest one or two things on the home page that it only does when you click. Turn it off any time in Settings or the tray menu.
- **Attachments, Notes & MCP**: Paste/drag images (sent only to vision-enabled models), auto-maintained `<project>/.maban/NOTES.md`, and external MCP / HTTP integration.

## Parallel Concurrency Controls

Configure under **Settings → Models → Concurrency**. Default limits:

| Setting | Default | Range |
| --- | ---: | ---: |
| Concurrent tasks | 3 | 1–16 |
| Workers per task | 6 | 1–16 |
| Total workers across tasks | 12 | 1–64 |

## Requirements & Quick Start

- **Desktop Installer (Windows 10/11 x64)**: Download `Maban-Setup-<version>.exe` from [Releases](https://github.com/Mars1314/codingBot/releases/latest). Self-contained (no Node.js required; requires Git Bash for worker `bash` tool).
  - *Note: The installer is currently unsigned, so Windows SmartScreen may show a warning — click "More info" → "Run anyway".*
  - *From 0.7.0 on, Maban updates itself from GitHub Releases: new versions download in the background, and you can restart to update right away or let it install the next time you quit (Settings → About). Upgrading from 0.6.0 or earlier needs one manual install.*
- **macOS**: There is no ready-made download. To use Maban on a Mac (Apple Silicon, macOS 13+), build it yourself with `npm run pack:mac` (output: `desktop/pack/release/Maban-<version>-arm64.dmg`). It is ad-hoc signed, opens directly on the Mac that built it, and does not update itself; rebuild it for each new version.
- **From Source**: Requires Node.js `>= 22.19.0` and Git.

```powershell
npm ci
npm run dev              # Backend: http://127.0.0.1:3737
npm run dev -w web       # Frontend: http://127.0.0.1:5173
npm run build -w desktop
```

### Try Parallel Dispatch Locally (No API Key)

Runs a simulated crew editing three modules inside a temp project and executes a real integration check:

```sh
npm run demo
```

## Tests & Self-Checks

```powershell
npm test -w server
npm test -w web
npm test -w desktop
npm run typecheck
node server/scripts/live-check.mjs
node server/scripts/dev-check.mjs
```

## Data Location

Stored under `%USERPROFILE%\.codingbot\` (override with `CODINGBOT_HOME`): `settings.json`, `secrets.json`, `tasks/<id>/`, `worktrees/<id>/`, `jobs.json` and `suggestions.json` (scheduled tasks and proactive suggestions), and `<project>/.maban/NOTES.md`.

## Known Limitations (Read First)

- **No OS sandbox**: Worker commands run with your current user permissions. Git worktrees isolate files, not OS security boundaries.
- **Plaintext API keys**: Saved in `secrets.json` (protected by OS file permissions). Do not use on shared machines.
- **Auto-fallback switches providers**: When enabled, a failing foreman request falls back to your worker model provider. Toggle off in **Settings → Network** if undesired.
- **Proactive help sends screenshots to your model provider** (when it is on and screenshots are enabled). Whatever is on the screen goes along, including chats and files in other apps. Turn off screenshots, or proactive help entirely, in **Settings → Schedules & proactive**.
- **Computer use acts as you** (once it is on). The window text, field contents and screenshots it reads go to your model provider, and text on the screen may try to trick it (for example a web page or email saying "send this file to someone"). Irreversible steps always ask you first; check which window and control the approval card names before you approve. Windows only.
- **Office documents**: Reading PDF, doc and xls files and rendering documents to images need the desktop app; rendering Office files and reading doc / xls also need Office or WPS on Windows. Excel charts, pivot tables, slicers and macros are lost if a workbook is re-saved through exceljs (the model is warned when it inspects such a file). Document scripts can reach the network.
- **Proxy support**: HTTP/HTTPS proxies only (no SOCKS). Localhost always connects directly.
- **Non-Git directories**: File locks only track `edit`/`write` tool calls in memory (shell commands like `sed -i` are not intercepted).
- **Large-scale benchmarks**: [`docs/eval/RESULT.md`](docs/eval/RESULT.md) currently covers 6 real small tasks; larger repositories and systematic comparisons against Codex / Claude Code are still in progress.

## License & Commercial Licensing

- Open-source under **[GNU AGPL-3.0](LICENSE)**. Free to use, study, modify, and self-host; modifications and network services built on Maban must also be released under AGPL-3.0.
- **Commercial License / Enterprise On-Premise**: If you need closed-source commercial embedding, white-labeling, or custom internal deployment without AGPL-3.0 obligations, email `1344096385@qq.com`.

## Community & Acknowledgments

- Thanks to the [LINUX DO](https://linux.do/) community for open technical exchange and feedback.
