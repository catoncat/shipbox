---
name: shipbox-setup
description: Install Shipbox on this computer and connect a web project to it, until the first report from the page arrives. Use when someone asks to set up, install or add Shipbox.
---

# Set up Shipbox in a project

This page is for a coding agent. Shipbox puts a feedback button on a web page. Each report becomes an order on this computer, and an agent can work on it.

Run the commands yourself. The person only decides, signs in and enters secrets. The setup is done when a report sent from the real page has arrived.

## 1. Look at the project

Find the HTML that every page shares, how the page starts for development, and its live address if it has one. The project must be a Git repository with at least one commit. If the page already loads a `widget.js` with `data-app`, stop and ask what the person wants.

## 2. Say what will happen

Tell the person in a few lines, in their language:

- Shipbox installs into `~/.local`, and a background service starts at login. `shipbox daemon uninstall` removes the service.
- The project gets one script line.
- New reports only notify them. Agents start on their own only after they turn that on.

Then settle where reports are kept, unless they already said so:

- **On this computer.** Works at once, for pages opened on this computer. Suggest this to try Shipbox. The inbox can move to a server later with its data.
- **On a server.** Needed when other people use the page. If they have no inbox yet, set one up first with [the self-hosting playbook](https://github.com/catoncat/shipbox/blob/main/skills/shipbox-selfhost/SKILL.md).

## 3. Install

Skip this if `~/.local/bin/shipbox --version` works.

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

It needs no root access. If `shipbox` is not found afterwards, use `~/.local/bin/shipbox`.

## 4. Connect the project

Run this in the project folder. Choose the default tool with `--agent` from `claude`, `codex`, `agy`, `pi` or `amp`. Use your own name if you are one of them. `amp` runs locally and connects to the Amp service. Keep the remote `amp-orb` runner separate. Add `--site https://example.com` if the page is live, or the inbox refuses its reports.

```sh
shipbox setup --local-inbox --agent claude
```

It asks nothing and is safe to repeat. Each line of the answer says what works and what to do about the rest.

- **Inbox on a server:** leave out `--local-inbox`. The command stops at the inbox. Ask the person to open the address it prints, choose *Existing inbox* and enter the address and admin token there. Never ask for the token in the chat. Then run the command again.
- **An agent is not signed in:** ask the person to do what the line says in their own terminal, then run the command again. Do not edit the service file: the next `shipbox daemon install` replaces it. Steps 5 and 6 work without an agent, so go on with them.

## 5. Add the line to the page

Put the printed `<script>` line before `</body>` in the HTML that every page shares.

- **With an inbox on this computer, the line and any policy change below must stay out of the production page.** Put them behind the check the project already uses for development, such as `NODE_ENV`. Visitors have no inbox at `127.0.0.1`.
- It must be a plain script tag in the HTML that the server or build sends. The widget reads its settings from its own tag, so a tag that a component or script loader inserts later does nothing. In Next.js, put a plain `<script>` in the root layout, not `next/script`.
- If the page sends a Content-Security-Policy, allow the inbox address in `script-src`, `connect-src` and `img-src`. Screenshots also need `data:` and `blob:` in `img-src`, and the widget needs `'unsafe-inline'` in `style-src`.

Leave the change uncommitted unless the person asks for a commit.

## 6. Send a report from the page

Start the page the way the project normally does and open it. If you can control a browser, use the feedback button, mark an element and send a short note. If not, give the person the address and ask them to do it. Do not send the report through an API: that skips the part you are checking.

```sh
shipbox doctor
```

The setup works when the line of the project no longer says `no report yet`. It takes a few seconds. Never say that it works before that. If nothing arrives, look at the browser console: a refused origin means that `--site` is missing, and a blocked script means the Content-Security-Policy.

If the same step fails twice, stop and show the person the exact error.

## 7. Finish

Tell the person:

- what you changed in the project,
- where their orders are: the console address in the `Daemon` line of `shipbox doctor`, not the inbox address,
- where to choose the default tool, mix tools by stage and preview saved presets under **Tools and models** (`#/models`),
- that they turn on automatic work there under Flow, and that agents then use their plan or credits.

Offer to add this line to the `AGENTS.md` or `CLAUDE.md` of the project, so that agents find the reports later. Add it only after a yes.

```text
User feedback: `shipbox feedback list --app <name>` lists it, `shipbox feedback get <id>` shows one report with its screenshot.
```
