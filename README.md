# Herdr Prompt Editor

Herdr App 的 Warp 风格 Prompt 编辑器 mod：⌘⇧E 打开原生多行编辑器，写好后用 ⌘↩ 发给打开时锁定的那个 Claude Code、Codex 或其他报告状态的 Agent，本地和远程机器都支持。还有图片（粘贴、拖入或选文件，发送时传到 Agent 那台机器）、模板（`{{提示}}` 占位、Tab 跳转）、Shift+Tab 切换 Claude Code 权限模式、导入终端里打了一半的 Prompt、发送记录与历史。

![Prompt Editor](preview.png)

- **安装、用法、实现说明**：[RECIPE.md](RECIPE.md)。安装 skill 在 [.claude/skills/installing-herdr-prompt-editor/](.claude/skills/installing-herdr-prompt-editor/SKILL.md)。
- **版本变化**：[CHANGELOG.md](CHANGELOG.md)
- **依赖的 Herdr 接口与实测结果**：[compatibility.md](compatibility.md)
- **测试**：`node --test tests/prompt-editor.test.mjs`（Node 22），用 `tests/fake-host.mjs` 模拟 Herdr 宿主，跑真实的 `main.js`。

mod 本身只有 `main.js` 和 `mod.json` 两个文件。

Created by Cheng Rovio.
