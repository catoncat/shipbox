# Shipbox skills · 接入手册

Choose a playbook by the task you want an agent to perform. Give it the linked `SKILL.md` from this checkout. Each directory can also be installed in an agent that supports the Agent Skills format.

| Task | Playbook | Done when |
| --- | --- | --- |
| 安装并接入项目 · Set up a project | [shipbox-setup](shipbox-setup/SKILL.md) | A report from the real page has arrived |
| 部署收件箱 · Host an inbox | [shipbox-selfhost](shipbox-selfhost/SKILL.md) | Health, widget, authenticated event delivery and persistence work |
| 接入网页 · Connect an app | [shipbox-integrate](shipbox-integrate/SKILL.md) | A test user can submit and read a reply in the right account |
| 配置自动化 · Configure workers | [shipbox-customize](shipbox-customize/SKILL.md) | The intended app receives events under the agreed policy |

To expose these directories to the daemon's skill catalog from a Shipbox checkout, set `export SHIPBOX_SKILL_DIRS="$PWD/skills"` in the daemon environment. It also scans `~/.agents/skills` and `~/.gemini/config/skills`. Discovery alone does not assign a skill to a worker. Choose by route with [selectSkills](../docs/hooks-and-runners.md).

维护仓库的状态机验证工具单独放在 [.agents/skills](../.agents/skills/verify-daemon-state/SKILL.md)。接入业务应用无需安装它。
