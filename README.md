<p align="center"><img src="resources/icon.png" width="84" alt=""></p>
<h1 align="center">Maliang · 马良</h1>
<p align="center"><strong>Give your computer a task. Pick the right target on screen.</strong></p>
<p align="center">English · <a href="README.zh-CN.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="#computer-use">Computer Use</a> · <a href="#privacy-and-masking">Privacy</a> · <a href="LICENSE">MIT</a></p>

Maliang is an open-source desktop assistant for Windows and macOS. Describe a goal in your own words, such as “Find where I can change notification settings in DingTalk,” and press **Return**. A vision model reads the screen and decides what to do next. When similar controls could match, Maliang numbers them on screen and waits for your choice.

For annotations alone, press **Shift Return** or click the pen. Marks appear on a transparent overlay that lets clicks pass through. Clearing them leaves the underlying document untouched.

![Illustration of a release checklist with a highlighted blocker, a circled deadline and an arrow pointing to Review](docs/annotation-example.svg)

*Illustration using sample data.* Try a follow-up like **“Move the arrow to the blocked item and leave the date circled.”**

> [!IMPORTANT]
> When Computer Use consults the model, it sends a screenshot of the **entire selected display**. A task can send several screenshots. The first image is unmasked, even if you ask for a mosaic. Use a trusted endpoint and [review the privacy limits](#privacy-and-masking) before starting.

## Quick start

Maliang runs from source and selects its desktop driver at runtime. Annotations work independently of the driver.

- **Windows 10 (1703+) and Windows 11** use Windows PowerShell 5.1, .NET Framework and UI Automation. No administrator rights or OCR service are required. Enterprise policies restricting PowerShell or dynamic compilation may prevent desktop control.
- **macOS 14+** requires Xcode Command Line Tools and a full Node.js distribution with headers.

Install [Node.js](https://nodejs.org/) 22.12 or newer and Git. If you use nvm, run `nvm install` inside the repository to use the version in [`.nvmrc`](.nvmrc).

```sh
git clone https://github.com/hi-neason/maliang.git
cd maliang
npm ci
npm run dev
```

On macOS, you can also double-click [`dev.command`](dev.command) in Finder after cloning. It installs missing dependencies on first use. The first launch prepares a local Electron runtime with the Maliang icon under `node_modules/.cache/maliang`. Later launches reuse it.

### Connect a vision model

Open **Settings → Vision model**. Choose a model that accepts images and can locate objects in them. Maliang uses the OpenAI Chat Completions format and requires no separate OCR service.

| Field | What to enter |
| --- | --- |
| API endpoint | A base URL such as `https://api.openai.com/v1` or a full URL ending in `/chat/completions`. Remote endpoints require HTTPS. A local server can use HTTP, for example `http://127.0.0.1:8080/v1`. |
| Model ID | The exact vision model ID provided by your server. |
| API key | Your provider's key. Leave it blank if your server does not require authentication. |

1. Click **Test connection**. This sends a built-in color sample, keeping your desktop private. It checks image recognition, not coordinate accuracy.
2. Click **Save and start**. In **System Settings → Privacy & Security** on macOS, manually allow Maliang under **Screen & System Audio Recording** and **Accessibility**, then quit and reopen the app. Annotation alone needs only screen recording access.
3. On a non-sensitive test page, press **Ctrl Shift M** (Windows) or **⌘ ⇧ M** (Mac), type “Scroll to the FAQ, open the first question and underline the answer” and press **Return**. Press **Esc** anywhere to stop. Use **Shift Enter** for annotations only.

Click the brush beside the prompt to reopen Settings. On macOS, you can also use **⌘ ,**, the menu bar brush, or **Dock → Maliang → Model and style**. The language selector previews English and Simplified Chinese. Save to keep your choice. The initial language follows the system, falling back to English. Instructions work in either language.

## Computer Use

| Action | macOS 14+ | Windows |
| --- | --- | --- |
| Show or collapse the prompt | ⌘ ⇧ M | Ctrl Shift M |
| Run a task | Return, ⌘ Return or the arrow button | Enter, Ctrl Enter or the arrow button |
| Annotate only | Shift Return or the pen button | Shift Enter or the pen button |
| Stop a running task | Esc anywhere or Stop | Esc anywhere or Stop |
| Collapse the idle prompt | Esc or × | Esc or × |
| Clear all marks and stop a pending request | ⌘ ⇧ K | Ctrl Shift K |

**Experimental. Stay with the task.** The model can misjudge targets and consequences. Never use this feature for secrets, real financial transactions or irreversible actions. On macOS, Maliang compiles an Objective-C++ module on first use. Windows loads a C# driver in a separate process for each task and stops it on completion or cancellation.

### How tasks run

You can describe the outcome without memorizing commands or listing clicks. The model uses your request and the current screen to choose actions. It can activate an app, click, scroll, type in a focused field, press a key or ask you to choose a target.

**Continuous actions.** The model can plan up to four routine actions in one window, such as focusing a search field and typing your exact query, or clicking a series of named controls. With streaming providers, Maliang can start while the model generates the remaining actions. It checks the foreground window, target and approval policy at every step. Subsequent clicks require a unique live name match. Typing requires the same verified editor to have focus. If a check fails, Maliang discards the remaining actions and observes again or stops. Confirmations, app switches, sends and final verification are handled separately.

**Screen refreshes.** If the display changes significantly before input, Maliang checks the target window and gives short animations time to settle. If the target still changes and no input was sent for that step, Maliang discards the plan and any approval, then locates the target again up to twice. Switching to another application or taking over stops further input.

**Successful tasks automatically mark their results.** By default, Maliang draws a green rectangle around text or search results, or a circle around a small icon or toggle, with a short caption alongside it. You can explicitly request other styles such as underlining. For a launch-only task, Maliang verifies the foreground app locally and labels its window outline. If the window is on another display or its bounds are unavailable, a caption identifies the foreground app. Blocked, failed and cancelled tasks add no completion marks. Undo removes annotations without reversing desktop actions. Marks beyond the 32 editable slots remain visible until the next redraw.

- **Switching apps.** The task panel shows the search term, app icon and name. Maliang matches installed apps locally and checks the foreground process and path after launch. You choose between multiple matches. The full app list stays local. Windows checks [known install locations](src/main/computer/windows.ts) for common apps. For other apps, bring the window to the foreground before starting.
- **Opening the browser.** Try “Open the browser and search for deepseek.” Maliang matches the system default browser against known applications. For a simple request to open a recognized app, you can start without switching windows or sending a screenshot to the model.
- **Web search.** Without a named provider, Maliang uses the browser address bar. Name Baidu, Bing, Google or DuckDuckGo to open results in a new tab in the active browser using a literal query from your request. Maliang can also open a tab or use Find.
- **Waiting for results.** After Enter in a browser or opening a search results tab, Maliang checks the page body locally for up to about 10 seconds. If the model reports a blocker and new content has appeared, Maliang checks a fresh screenshot in read-only mode without resubmitting the search.
- **Windows Notepad.** In modern Notepad, Maliang checks the foreground process, keyboard focus and write access. For recognized requests such as “Create a file named demo.txt on the desktop”, it uses Ctrl+T and verifies a new empty editor before typing, so an open tab with the same filename stays untouched. Creating a file or explicitly requesting a save allows Ctrl+S in the verified editor. Smart approval asks first. The folder and filename are set through Save As.
- **Virtual pointer.** A pointer on the overlay travels to the target. It turns amber for approval and pulses when a click is issued. Supported buttons use macOS Accessibility or Windows UI Automation directly. Other clicks and scrolling may move the system pointer. Avoid using the keyboard and mouse while the task is running.
- **Locating controls.** Maliang uses Windows UI Automation or macOS Accessibility to refine clicks and verify targets locally. Unverifiable controls or focus changes can stop the task. Windows secure desktops and elevated windows are outside the scope of ordinary desktop control.

For version requests such as “Open About Dictionary”, Maliang checks the system app path and the About menu item, then verifies the app name and version in the macOS panel locally.

### Choose a target or approve a step

When 2–4 similar targets match, Maliang numbers them on screen and pauses to ask which you mean. For example, if two cards both have a Details button, reply “2,” “the one on the right” or the option label. You can also click a numbered option in the task panel to resume. Numbers, clear directions and matching labels resolve locally. For other descriptions, the model receives your reply, the candidate list and the original frame to identify one option. **Choosing a target never authorizes a sensitive action.**

Click the brush in the menu bar or prompt, open **Settings → Permissions**, select a mode and save. Existing configurations default to Smart approval.

| Mode | When Maliang pauses |
| --- | --- |
| Ask every time | Before launching an app, searching the web, clicking, scrolling, pressing keys or typing. |
| Smart approval (default) | Before sending, deleting, paying or taking an uncertain step. Routine navigation and drafting your exact text in a verified, focused editor can proceed automatically. |
| Full access | Skips step approvals, including sending and deleting. Stay with the task because mistakes may be irreversible. |

All modes respect system permissions, block protected fields, check foreground targets and ask you to resolve ambiguity. For an unlabeled icon, Maliang can send the full screen and a 3× close-up for a second assessment. **Allow this step** approves one action and expires after **45 seconds**. If an app fails to acknowledge a press, Maliang checks the screen and avoids replaying the input.

Each task uses one display for up to **4 minutes**. The standard limit is **12 steps**. In the Simplified Chinese macOS Calculator, a single basic expression can contain up to 22 characters, with up to 24 steps including launch and equals. This requires a zero display, no masks and Smart approval or Full access. Maliang checks each prefix through Accessibility and captures the final result. Maliang supports single-line text entry and a small set of keys. Voice input and command execution are unsupported. Press **Esc** anywhere or click **Stop** to cancel. Annotation undo cannot reverse actions already taken in another app.

## Annotate and revise

Open the prompt on the target display or drag it there by the six dots before your first request. Send each annotation with **Shift Enter** or the pen button. Use **Enter** in annotation-only mode. Try these instructions in sequence on a checklist like the one above.

| Goal | Instruction |
| --- | --- |
| Find a target | “Highlight the blocked task in yellow and circle its deadline in red.” |
| Add a mark | “Also point a blue arrow at Review.” |
| Edit one mark | “Make just the arrow a bold green marker stroke and add the note ‘Start here’.” |
| Remove one mark | “Remove the circle around the date.” |

- **Continue editing** with the pen on the compact toolbar. Collapsing the prompt keeps your marks visible.
- **Undo and redo** up to 10 steps with the curved arrows. A successful new change clears the redo history.
- **Cancel** stops the current request and keeps your draft and existing marks. **Clear** removes all marks and history and returns focus to the prompt.

### Tools and styles

Combine **underlines, rectangles, circles, highlights, arrows and text notes** in a single request. Four more tools help with walkthroughs and presentations.

| Tool | Try saying |
| --- | --- |
| Spotlight | “Keep the total and the Pay button bright. Dim everything else.” |
| Step numbers | “Number the email field, password field and Sign in button in that order.” |
| Smart mosaic | “Cover the avatars in this sample contact list with a mosaic.” |
| Solid redaction | “Black out the sample phone numbers and leave the names visible.” |

In **Settings → Appearance**, preview all ten tools against light and dark backgrounds. The preview uses local sample data. Changing the defaults redraws existing marks without a model request. You can override them per mark, for example “Use a neon arrow, a dashed box and a hand-drawn circle.”

| Setting | Choices | Default |
| --- | --- | --- |
| Pen | Standard, Sketch, Marker, Brush, Chalk, Neon, Minimal, Dashed | Standard |
| Weight | Fine, Regular, Bold | Regular |
| Animation | Static, Fade, Draw | Draw |

Request red, orange, green, blue, purple, yellow, cyan, pink, white or black. Animations respect the system's reduced motion preference. Privacy covers appear immediately.

## Privacy and masking

- **What leaves your device.** Annotation requests usually send a JPEG of the target display, your instruction and the current marks, including coordinates and note text. For a recognized single-target explanation such as “Explain this code” after marking line 14, Maliang sends only a close-up of the target and your instruction. Arrows, multiple targets and combined edits can still require the full screen. Annotations capture images on demand. Maliang does not save screenshots to disk. Your provider's retention policy applies.
- **Computer Use.** When a task first needs a screen observation, Maliang starts a local stream of the target display. It keeps the latest frame for checks, falls back to individual screenshots if needed, and stops the stream on completion or cancellation. Only selected images are sent. A planning request already sent may be discarded if the page changes. The same model receives task instructions, screenshots, action history, optional target close-ups and free-form clarifications. Hide unrelated content across the entire display before starting. Approval prompts cannot guarantee that the model will detect every sensitive action.
- **What the model can see.** It needs the original image to find new targets. On later requests, Maliang overwrites pixels within existing mosaic and solid masks before encoding the JPEG. Newly visible or missed content can still reach the provider.
- **What viewers can see.** A mosaic uses opaque generated blocks independent of the source pixels. Solid redaction uses black. Both cover only the desktop overlay. Sharing the underlying application window directly can expose the original content.
- **What stays local.** Settings live in `model.json` under Electron's `userData` directory. Electron `safeStorage` encrypts the API key. Changing the endpoint requires entering the key again.
- **Task logs.** Right-click the tray icon and choose **Open task log folder**. Maliang keeps one JSONL file for each of the last 30 Computer Use tasks in `userData/logs/computer-use`. Logs contain steps, timings, process IDs, control types, coordinates, action results and reasons for stopping. They exclude screenshots, instructions, contact names, typed text, raw model replies and API keys. Maliang never uploads these files.

**Check the result before presenting.** Marks stay at fixed coordinates on one display. Clear and reapply them after scrolling, moving a window or switching pages. The model can miss sensitive content or misplace a mark, especially around small text and dense tables. Protected windows may be unavailable. The current limit is 32 marks.

## Development

Maliang uses Electron, React, TypeScript and SVG. [Capture](src/main/capture.ts) supports individual screenshots and task-scoped screen streams, the [action queue](src/main/computer/queue.ts) receives streamed plans, the [vision client](src/main/vision.ts) validates model output, and the [overlay](src/renderer/Overlay.tsx) projects coordinates from a 0–1000 range to the display. Follow-up requests update only the affected marks. Translations live in [src/locales](src/locales).

`npm run dev` restarts the app after changes to `src/`, `native/` or `resources/`. A restart discards marks, history and unsent text. Saved settings persist. Press Ctrl+C to stop the development process.

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Check TypeScript types. |
| `npm test` | Run geometry, pen rendering and model protocol tests. |
| `npm run test:desktop` | Run the Electron smoke test with a simulated screen, temporary configuration and local model stub. Quit the development instance first. |
| `npx --no-install electron tests/windowsStream.cjs` | Test isolation, frame updates and cancellation with synthetic video, without capturing the desktop. |
| `npm run test:windows` | Exercise real clicks, typing, scrolling, password protection and cancellation in a separate Windows fixture. Leave the mouse and keyboard idle. |
| `npm run build` | Type-check and compile to `out/`. This does not produce an installer. |

## License

[MIT](LICENSE) © 2026 hi-neason
