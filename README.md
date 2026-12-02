# <img src="icon.png" alt="图标" width="40" align="absmiddle"> Herdr Prompt Editor

Herdr App 的 Warp 风格 Prompt 编辑器 mod。在原生多行编辑器里写好 Prompt，按 ⌘↩ 发给打开编辑器时锁定的 Claude Code、Codex 或其他报告状态的 Agent，本地和远程机器都支持。

![Prompt Editor：正文里的 [图片 #1] 对应上方的缩略图](preview.png)

## 主要功能

- **多行编辑**：⌘⇧E 打开，Enter 换行，⌘↩ 发送，Esc 关闭并保留草稿。中文输入法、撤销、按词移动都能用；输入法组词时按 ⌘↩ 不会误发。
- **两种模式**：浮动窗口，或停靠在目标 pane 下方的 Composer，来回切换时草稿和目标都不变。
- **锁定目标、校验后再发**：打开时锁定当前 Agent。发送前核对它还是同一个进程，并检查终端状态。Claude Code 的 plan 审批框和提问框仅在选中可输入文字的选项时允许发送；Codex 的审批框和提问框不发送。
- **发送结果可追溯**：发送记录先写盘。结果拿不准时标「待确认」，由你选「已收到 / 没收到，重发 / 不发了」。编辑器不会自动重发。
- **图片**：⌘V 粘贴截图（剪贴板里是图片文件路径也认）、把图片文件拖进来，或点「添加图片」选文件。图片在正文里显示成 `[图片 #N]`，编辑区上方有缩略图。发送时自动传到 Agent 所在的机器，Claude Code 能直接看图。
- **模板**：⌘T 打开模板面板，可以搜索、插入、保存。模板里用 `{{提示}}` 标出要填的地方，插入后按 Tab 依次跳过去。
- **接管终端里打了一半的字**（Claude Code、Codex）：打开时尝试导入终端输入框里的草稿，发送前清空能识别的输入框。编辑器会尝试区分草稿和灰色输入建议，无法判断时会请你选择是否导入。
- **Shift+Tab 切换模式**（Claude Code、Codex）：标题栏显示当前模式（Claude Code 的 auto / manual / accept edits / plan，Codex 的 default / plan），Agent 空闲且终端显示常规输入框时，按 Shift+Tab 即可切换。
- **草稿与历史**：每个终端一份草稿，关窗、重启 Herdr 后都在。可以开启本机历史，搜索、载入、复制、清空。

## 安装

在运行 Herdr App 的 Mac 上：

```sh
git clone https://github.com/YuhaoCheng/herdr-prompt-editor ~/herdr-prompt-editor
bash ~/herdr-prompt-editor/.claude/skills/installing-herdr-prompt-editor/scripts/install.sh
```

脚本会拷贝 mod、跑 `herdr-app check`（不通过就回滚），并把 ⌘⇧E 绑到这个编辑器。⌘⇧E 已被别的命令占用时，脚本会装好 mod，保留 `keys.json`，并列出原绑定。确认替换后，加 `--force` 重跑。详见 [RECIPE.md](RECIPE.md) 和安装 skill 的 [SKILL.md](.claude/skills/installing-herdr-prompt-editor/SKILL.md)。

## 最近更新

### 1.0.0 — 2026-12-01

- 统一安装、发送和兼容性说明，明确不同场景下的操作和限制。

### 0.5.2 — 2026-12-01
- 修复：Claude Code 弹出 plan 审批框或提问框时发不出去。现在在终端里选中「Tell Claude what to change」或「Type something.」后，可以用编辑器写好再发。

### 0.5.1 — 2026-11-30
- 修复：macOS 上从剪贴板 ⌘V 截图时，有的截图工具放进剪贴板的是图片路径，编辑器里只出现一串路径文字、没有缩略图。现在会自动换成图片。

### 0.5.0 — 2026-11-30
- 新增图片：粘贴、拖入或选文件，发送时传到 Agent 所在的机器。
- 修复：Claude 在输入框里显示灰色建议时，建议会被当成打了一半的字导入，发送也会报「没能清空」而发不出去。现在以编辑器里的内容为准。

### 0.4.0 — 2026-11-22
- 新增 Prompt 模板：⌘T 打开，`{{提示}}` 占位，Tab 跳到下一个。
- 新增 Shift+Tab 切换 Claude Code 权限模式，标题栏显示当前模式。
- 修复：Composer 里在历史搜索框打字，从第二个字起会跑进编辑器。

### 0.3.0 / 0.3.1 — 2026-11-18
- 新增：打开时导入 Claude Code 终端输入框里打了一半的字，发送前清掉终端里那段，只发编辑器里的内容。
- 修复：起过名字的 Claude Code 会话认不出输入框。

更早的版本和每条改动的细节见 [CHANGELOG.md](CHANGELOG.md)。

## 文档

- [RECIPE.md](RECIPE.md)：用法、界面、行为细节和实现说明
- [CHANGELOG.md](CHANGELOG.md)：完整的版本变化
- [compatibility.md](compatibility.md)：依赖的 Herdr 接口和实测结果
- 测试：`node --test tests/prompt-editor.test.mjs`（Node 22），用 `tests/fake-host.mjs` 模拟 Herdr 宿主，跑真实的 `main.js`

mod 本身只有 `main.js` 和 `mod.json` 两个文件。

作者 Cheng Rovio。图标 `icon.png` 由 ChatGPT 生成。
