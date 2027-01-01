# Changelog

## Unreleased

**Tools and models**

- Choose a default tool and mix tools and models by stage from the main navigation. Save named presets for all projects or one project, preview a preset and apply the changes together. A choice made on one order leaves those settings alone.
- `shipbox setup --agent amp` now selects local Amp. It works in the order's checkout and still uses the Amp service. Existing `amp-orb` settings keep running remotely.

**Delivery**

- The console links directly to a published preview. If a later release may already include an order, Shipbox can [verify it](docs/auto-recovery.md#when-a-push-succeeds-and-the-runtime-update-fails) without publishing again. An old question stays in the conversation after work resumes.
- A busy customer installation can wait and retry the approved release automatically. If the response goes missing, Shipbox checks what is running before it closes the order.
- The console shows whether to restart development, retry deployment or verify the running version. Orders published together stay together for verification. After recovery, the earlier failure stays in the history and the final summary shows the result.

**Merging**

- Shipbox can run from a [separate source installation](docs/source-release.md). Your unpublished commits stay in your development checkout when another order ships. `shipbox daemon status --json` reports the commit the daemon loaded.
- Ask for a branch preview with `/preview` in an owner note. With automatic delivery enabled, the daemon checks the candidate and publishes the order branch for review. A later `/ship` instruction allows delivery to main.

- `dispatch.afterMergeCommand` runs on main after an order is merged and before it is published. A project can use it to settle what Git does not see as a conflict, such as two orders with the same database migration number.

**Feedback box**

- Tapping a suggested answer puts it in the reply box, so customers can change it or add to it before they send. Text they already typed stays.

**Restart**

- `shipbox daemon restart` no longer kills a running daemon that is slow to answer or reports an error. It says so and leaves the running work alone. Before, this could interrupt a merge or a deployment, even with `--drain`.
- While the daemon drains, the next order of a split waits for the restart instead of starting and delaying it.

**Orders**

- Starting a requirement whose project has no repository is refused, and the requirement stays as it was. An order that is queued for an agent but never starts goes to a person instead of waiting forever.
- "Don't use the heavy model" in a note no longer selects the heavy model.
- A deployment that fails with `fetch failed` or `socket hang up` is tried again when the network is back. Before, automatic recovery could have an agent write the whole order again.

## 0.8.0 (2026-12-29)

**Set up**

- `shipbox doctor` and `shipbox setup` say when an agent is signed in for the terminal but not for the background service, for example through an exported `ANTHROPIC_API_KEY`, and how to fix that.
- The sentence for your agent now asks for the installation too. Without that, Claude Code in auto mode sometimes refused to run the installer.
- `scripts/deploy-widget.sh` puts a new version of the feedback widget on a server that runs the inbox, without a restart.
- `bun scripts/ship.ts` releases a change to Shipbox itself: it pushes to `main` and updates the inbox server, the widget and the local daemon, whichever is behind. It replaces `scripts/deploy-local.ts`.

**Backup and deletion**

- The inbox backs up its database and uploads every day and before each new version, and keeps seven. Before, it saved only the database, and only for a new version. `SHIPBOX_BACKUP_DIR` puts them on another disk. The daemon does the same for orders and settings.
- Restore a backup from the console or with `shipbox data restore`. What it replaces is backed up first.
- Choose how long closed feedback stays. By default it stays forever.
- Export or delete everything one customer sent to a project. Deleting also removes it from the backups, the orders, the agent sessions and the working folders on this computer. Costs and deliveries stay. Update every daemon before you use this, because an older one keeps its copies.

**Notifications**

- Shipbox can write to you on Telegram when an order needs you, goes live or is undone, also while the console is closed. Connect your own bot under Notifications in the settings. Each thing is sent once. Messages link to the order when the console has a remote link.

**Undo**

- One tap takes a live change off again. Shipbox reverts exactly the change of that order, runs the checks and ships the result, without an AI. If later work changed the same lines, nothing is touched and you can let the AI do it. Undo restores code, not stored data.

**Feedback box**

- Customers no longer miss a reply. The card with a question or a result stays until they open or close it, also after a reload, and a reply that arrives while the feedback box is open shows once it closes. The card shows the reply itself. On phones it leaves room for a tab bar.
- Customers can mark all their feedback as read in one tap.
- `data-notifications="false"` on the script turns the reply cards off.

**Console**

- Runtime errors without an order are now organized per project by a lightweight text-only Error Desk agent into four lanes (fix recommended, ongoing upstream waves, linked to open orders, and folded noise), with source-level deduplication, live 15-minute hit/session counts, reversible mute controls (7 days, current release, or forever), and Layer 2 code-check quota protection.
- The first page starts with what needs you. Each question has answers to tap, and orders that stopped for the same reason share one card.
- An order has one of four states: it needs you, the AI is working on it, it waits for a customer, or it is done.
- An order is one conversation. Write in it to correct, add to or reopen the work. It shows whether the AI read your message.
- Ideas replace requirements. Talk an idea through with the AI and press Start when you want it done. The AI gets the whole conversation.
- Select several orders and ideas, finished ones too, and combine them into one order.
- Only what a person wrote has a bubble. Answers, progress and results of the AI are plain text in one column.
- While the AI works, the order shows its own short notes in your language, without commands and file names. What the AI decided by itself stands with the run that decided it.
- The console no longer shows reply cards of the feedback box in the corner. The first page and Telegram already say what is new.
- A question that the AI could not answer stays in the order and can be asked again with one tap.
- Setting an order aside is gone. Turn it into an idea or close it. A message reopens a closed order. Orders that were set aside become ideas.

**Working on orders**

- When the AI wants to ask you something, it first checks whether the question is really yours to decide. If it is not, it goes on with the work.
- New feedback about a page that an order is already changing goes to that order.
- An order that the daily limit for automatic work holds back says so, and you can start it at once. Otherwise it goes on by itself when there is room.
- A restart waits until the AI has answered the question you asked.
- A question in a finished order gets an answer without starting the work again. A request for a change, a complaint or anything that needs live data starts the next round. Sometimes the order closed again within seconds, before the AI had read the message.
- AI answers describe the latest main branch. They described the checkout on your computer, which could be days behind.

**Removed**

- The `defer` action and the `deferred` status of work orders in the API, CLI and MCP server.

- The Metrix.Bar dashboard for the macOS menu bar. Use the web console at `http://127.0.0.1:4195/console/`. To change model prices, edit the file that `dev-cost pricing --path` prints.

## 0.7.0 (2026-12-29)

**Set up**

- Your coding agent can set up Shipbox: send it one sentence from the README or the setup page. `shipbox setup` connects a project without questions, and `shipbox setup --guide` prints the instructions for agents.
- The first installation starts Shipbox and opens a setup page. There you connect an inbox, a project and an agent, copy the line for your web page and see the first report arrive. Shipbox can run the inbox on your computer itself.
- `shipbox doctor` checks the daemon, inbox, agent and projects, and says how to fix what is missing.
- `shipbox daemon install` works before an inbox is set.

**Working on orders**

- Errors with the same cause share one order and are resolved together.
- Automatic checks with agy finish again. They ended without an answer when the agent tried to run a command.
- An order that was merged but not deployed can be shipped by hand.
- New orders appear in the console before triage has finished.

**Console**

- On a phone, order cards, the conversation of an order and the settings menu are easier to read. A switch shows the desktop layout.
- You can filter orders by reporter and source, and the search completes what you type. Titles of captured errors are short.
- Feedback you send about the console shows on all your devices.

**Widget**

- You can mark menus and dialogs that are open on the page.

## 0.6.0 (2026-12-28)

**Install and upgrade**

- One command installs Shipbox on macOS or Linux, and `shipbox upgrade` replaces it. An upgrade waits for running orders, backs up orders and settings, and returns to the old version if the new one does not work.
- `shipbox daemon install`, `start`, `stop`, `restart` and `status` now also manage a background service on Linux.
- The inbox is available as a Docker image. It saves a copy of its database before a new version opens it.

**Working on orders**

- A web console shows every order, what stopped it and what needs your decision. It is available in English and Chinese, shows costs in US dollars or yuan, and works on a phone.
- You can take over an order from any terminal and hand it back. This no longer needs Rex or agy.
- Shipbox can check reports before work starts, continue stopped orders, split large ones and rebuild committed output before it merges. All of this is off until you turn it on.
- Replies use the language of the person who sent the report.
- You can create an order yourself and attach screenshots and files to orders, notes and replies.

**For agents**

- The CLI and MCP server can do everything the console does.
- Each order gets its own copy of the dependencies, and the agent decides which checks to run while it works.

**Changed**

- `shipbox daemon status --json` and `shipbox daemon install --json` return `file` and `definition` instead of `plistPath`, `plistXml` and `unit`.

## 0.5.0 (2026-12-10)

First public release.
