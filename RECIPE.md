# Prompt Editor

**Created by:** Cheng Rovio
**Version:** 0.4.0
**Description:** 适用于 Herdr App 的 Warp 风格 Prompt 编辑器：在原生多行编辑器里写好 Prompt，用 ⌘↩ 发给打开时锁定的那个 Claude Code、Codex 或其他报告状态的 Agent，本地和远程机器都支持。

![Prompt Editor](preview.png)

## Installation

安装 skill 就在本仓库的 `.claude/skills/installing-herdr-prompt-editor/` 里，在运行 Herdr App 窗口的那台 Mac 上执行：

```sh
git clone https://github.com/YuhaoCheng/herdr-prompt-editor ~/herdr-prompt-editor
cd ~/herdr-prompt-editor
bash .claude/skills/installing-herdr-prompt-editor/scripts/install.sh            # ⌘⇧E 被占用时以退出码 3 结束，keys.json 不改
bash .claude/skills/installing-herdr-prompt-editor/scripts/install.sh --force    # 确认替换原来的 ⌘⇧E 绑定
```

在本仓库里打开 Claude Code 时，这个 skill 会自动加载，直接说「装 prompt editor」也行。用法、退出码和卸载见 skill 的 `SKILL.md`。

脚本装的是它所在仓库里的 mod，不用另外指定源码位置；要装别处的 checkout 就设 `PROMPT_EDITOR_SRC`。它做三件事：
1. 把 `main.js`、`mod.json` 拷到 `~/.config/herdr-app/mods/prompt-editor/`，已有旧版本时先备份。
2. 跑 `herdr-app check`，不通过就回滚。
3. 在 `keys.json` 的 global 段加一行 `"cmd-shift-e": "mod.open:prompt-editor"`。

手动安装就是这三步自己做。本文件、`preview.png`、`CHANGELOG.md`、`compatibility.md`、`tests/`、`.claude/` 都不用拷。

## Usage

- **打开**：先点一下要发给它的 Agent 终端，再按 **⌘⇧E**。目标在打开时锁定，之后切 Tab、切 Space 都不会改变。
- **编辑**：**Enter** 换行，**⌘↩** 发送，**Esc** 关闭并保留草稿。⌘A/C/V/X/Z、按词移动、鼠标选择、中文输入法都可以用。
- **两种模式**：标题栏的「停靠到底部」把编辑器变成目标 pane 下方的一个面板（Composer），「改为浮窗」变回浮动窗口。下次按 ⌘⇧E 会沿用上次的模式。焦点在 Composer 上时按 ⌘⇧E 会关掉它。
- **发送结果**：显示在编辑器上方。
  - 已送达：编辑器清空。
  - 已提交未确认：编辑器清空，原文可「恢复到编辑器」。
  - 没有发送：草稿原样保留。
  - 待确认：给出「已收到 / 没收到，重发 / 不发了 / 查看终端」，不会自动重发。
- **历史**：第一次发送后会问要不要在本机保存历史。标题栏「历史」可以搜索、载入（⌘Z 可撤回）、复制、删除、关闭，以及清空所有 Agent 的历史。
- **草稿**：每个终端一份，存在 `~/.config/herdr-app/data/prompt-editor/v2/`。关窗、切模式、重启 Herdr、mod 热更新后都在。
- **终端里打了一半的内容**（只支持 Claude Code）：
  - 按 ⌘⇧E 打开时，读一次终端输入框。编辑器是空的就直接导入，卡片上有「撤销导入」；编辑器已有草稿就弹卡片，选「追加到草稿末尾 / 替换草稿 / 不要」。
  - 折叠的粘贴（`[Pasted text #N +M lines]`）取不出来，导入时去掉，卡片里会写明。
  - 发送时只发编辑器里的内容，终端输入框里原来那段会被清掉。
  - 在浮窗和 Composer 之间切换不会再导入一次。
  - 其他 Agent 不导入也不清空，底部提示行会提醒先自己清空终端输入框。
- **模板**：
  - 标题栏「模板」或 **⌘T** 打开模板面板，焦点在搜索框：打字过滤（名称和内容都搜），↑↓ 选，Enter 插入。再按一次 ⌘T 或 Esc 收起。
  - 存模板：在编辑器里写好内容，用 `{{提示}}` 或 `{{}}` 标出要填的地方，在面板底部填名字，点「把当前内容存为模板」。名字留空就用第一行，和已有模板撞名就加 (2)；填了已有的名字就覆盖，改模板就是插入、修改、再填同名存一次。删除要点两次。
  - 插入：编辑器是空的就整段替换（⌘Z 可撤回），否则插在光标处。插入后第一个 `{{…}}` 被选中，直接打字就替换掉。
  - **Tab** 跳到下一个 `{{…}}`，最后一个之后绕回第一个。正文里没有 `{{…}}` 时 Tab 还是缩进。
  - 还有 `{{…}}` 没填就按 ⌘↩：先提醒一次，紧接着再按一次才原样发送。每次发送都会重新提醒。
  - 模板对所有 Agent、浮窗和 Composer 通用，存在 `_settings.json` 里，「清空全部历史」不会动它。
- **切换模式**（只支持 Claude Code）：标题栏状态后面显示 Claude Code 当前的权限模式（如 `⏵⏵ auto mode`、`⏸ plan mode`）。在编辑器里按 **Shift+Tab**，等于在终端里按一下 Shift+Tab，切到下一个模式；草稿不动，终端里不提交任何东西。Agent 在工作时不切换，等它停下再按。其他 Agent 上 Shift+Tab 还是反缩进。

## What you see

- **浮窗**（默认 720×360，可拖右下角 ◢ 调整，范围 420×220 到 1600×1000，双击 ◢ 复原）：
  - 标题栏高 34px：状态圆点（颜色是该 Agent 的 working/blocked/done/idle 主题色）、`程序名 · 终端地址 · space / tab`（点它会跳到那个 Agent）、实时状态文字和 Claude Code 的模式、「模板」「历史」「停靠到底部」三个按钮、✕。
  - 标题栏下方依次是：发送结果卡片（有记录时显示）、历史征询（第一次发送后）、模板面板和历史面板（打开时）、编辑器（markdown 高亮、自动换行、无行号）。
  - 底部一行：提示文字和字数统计。
- **Composer**：同样的内容铺满一个 mod pane，没有缩放把手。Herdr 的 pane 标题条显示 `prompt-editor`。
- 所有颜色都取自 `theme()`，深浅主题都能用。

## How it behaves

- **Agent 状态**：
  - working：直接发，用 `hc send --if working` 让 Agent 排队。
  - idle：用 `--if idle` 发。
  - done：不带条件发。
  - blocked：拒发，提示先去终端处理。
  - Prompt 以 `!` 开头：拒发。Claude Code 收到这样的粘贴会进 shell 模式，回车后直接当命令执行。
  - 终端里已经没有 Agent（退回 shell）：拒发，避免 Prompt 被当成命令执行。
- **身份校验**：打开时记下 `created_ms + foreground.pid + app`，发送前用 `hc get` 再核对一次。进程变了就拒发，提供「重新锁定」。
- **清空终端输入框**（Claude Code）：校验通过后用 `hc read --lines 0` 读屏，输入框不空就用 `hc keys` 成对按 `ctrl+u` `ctrl+k`（每行 2 对，另加 2 对余量），再读屏确认空了，然后用 `hc get` 再核对一次 Agent 才发送；最多两轮，清不干净就不发送、草稿保留。只按这两个键，不按 Esc、Ctrl+C、Enter。终端处于 shell 模式（输入框开头是 `!`）时一个键都不按，直接拒发。认不出输入框时不清也不导入，和 v0.2.0 一样。
- **发送记录**：先写盘再调用 `hc send`。拿不准的结果（超时、关窗、热更新、返回无法解析）一律记为「待确认」。待确认产生后 65 秒内不许重发。
- **输入法**：组词时（预编辑文字还没上屏）按 ⌘↩ 不会发送，按 Tab 不会跳占位符。
- **切换模式**：按 Shift+Tab 后依次是：用 `hc get` 核对还是打开时那个 Agent，并且状态是 idle 或 done（working、blocked、重启过、退回 shell 都不按键）→ 读屏，确认是看得到模式行的平常输入框（开着菜单、对话框或在 shell 模式时不按键）→ `hc keys … shift+tab` → 等 150ms 再读屏，更新标题栏。发送和切换互斥：正在发送时不切换，切换途中不发送。读不出模式时标题栏不显示模式。切换途中多按的次数攒着，下一轮一起按。在终端里直接切的模式，标题栏要等下次读屏（打开编辑器、按 Shift+Tab、发送）才跟上。

## Built from

- **单个 `main.js`**：一个 `View`，同时是两种 copy。
  - 浮窗由 `mod.json` 的 overlay 打开：`kind: "window"`，`key: "prompt-editor"`，`frame: "none"`。
  - Composer 由 `pane.split {direction: "down", pane, mod: "prompt-editor", props: {mode: "composer", target, tab}}` 打开。
- **⌘↩ 拦截**：`cx.bind_keys` 在 `PromptEditor > Input` 上下文里把 `cmd-enter`（Linux 另加 `ctrl-enter`）绑到 `prompt_editor::Send`，根元素用 `key_context("PromptEditor")` + `on_action` 接收。
- **Tab / Shift+Tab / ⌘T**：编辑器外层 div 的 `key_context` 按状态拼成 `PeBody[ pe_fields][ pe_claude]`：正文里有 `{{…}}` 才带 `pe_fields`，目标是 Claude Code 才带 `pe_claude`。`tab` 绑在 `pe_fields > Input`，`shift-tab` 绑在 `pe_claude > Input`，条件不满足时这两个键落回编辑器自己的缩进和反缩进。`cmd-t`（Linux 另加 `ctrl-t`）绑在 `PromptEditor`。
- **herdr 接口**：`focused` `agents` `terminals` `panes` `hc` `run`（`pane.split` `pane.close` `pane.focus` `agent.focus`）`openOverlay` `closeOverlay` `nextCommand` `readTextFile` `writeTextFile` `appHome` `theme` `window`。
- **gpui-base 组件**：`EditorState` + `Editor`、`InputState` + `Input`（历史搜索框、模板搜索框和名称框）。
- **外部程序**：只通过 `hc get`、`hc read`、`hc keys`、`hc send` 调用 herdr-core，参数以数组传入。
- **读输入框**：`claudeInput(screen)` 取屏幕最后两条整行 `─` 线之间的内容，首行前缀 `❯ `（shell 模式 `! `），续行缩进 2 格。软折行按「上一行宽度 + 下一行首个词宽度 > 线宽 - 2」判定。
- **读模式**：`claudeMode(screen)` 在下面那条线之后找 `图标 小写单词 on` 这样的行。打开时读的那一次屏同时用于显示模式和导入。

## Watch out

- 写盘只能用 `writeTextFile`：原子写入、带 CAS，单个文件上限 1 MiB。`localStorage` 每个 copy 一份，浮窗和 Composer 之间不共享。
- `herdr-app check` 期间不能写 app 目录，所以 `init()` 里只读不写。
- 关掉的 copy 留下的宿主调用（`exec`、`hc`、`writeTextFile`）永远不会结束。模块级的写队列要给每一步计时，卡住的就放行，不然所有 copy 都会卡死。
- `fs.readdir` 只能读 home 下的目录，被拒时是**同步**抛错，`.catch()` 接不住，要放在 `try { await … }` 里。自定义的 `HERDR_APP_HOME` 不在 home 下时，改用 `exec("ls")` 列目录。
- mod pane 的 `init` 第一个参数不带 props，要用 `props()`。
- 新开的 pane、从 Composer 切回浮窗时，都要延迟约 150ms 再 `focus()` 编辑器。否则键盘会落在终端里。
- Composer 的高度由 Herdr 按 50/50 切分，没有接口能设定。
- `hc send` 不支持幂等 ID，做不到「恰好一次」。目标终端里有人没发完的输入时，core 最多扣 60 秒，然后把它和 Prompt 一起提交；用 `hc keys` 清空后就不再扣。
- 屏幕上分不清软折行和真换行，只能按宽度猜，导入的文本偶尔会多或少一个换行。输入太长、首行被顶出屏幕时认不出输入框。
- Ctrl+Y 只能找回最后一次 `ctrl+u` 删掉的那段，清空后的终端内容找不回来；要用就靠导入。
- 绑定了的键要「交还」给编辑器，不能在 action 里 `cx.propagate()`：实测 action 会冒泡到 Herdr，被当成未知命令，弹出报错 toast。只能用 `key_context` 让绑定在不需要时不匹配。
- 0.1.16 上 `EditorState` 和 `InputState` 的 `focus` / `blur` 事件不触发，不能靠它们判断键盘在哪。历史或模板面板开着时，Composer 不在 render 里把焦点抢回编辑器。
- 有 `{{…}}` 时 Tab 不再缩进。Claude Code 目标上 Shift+Tab 不再反缩进。
- Claude Code 的模式行文案不统一：`accept edits on` 不带 mode，`manual mode on` 后面不带 `(shift+tab to cycle)`。文案改了就认不出，标题栏不显示模式，Shift+Tab 也不按。
- `hc keys` 会先等终端安静再按，也不拒绝 blocked。Agent 工作中按，键可能落进刚弹出的确认框，所以只在 idle / done 时按。
- shell 模式下状态行换成 `! for shell mode`，模式行看不到，但 Shift+Tab 仍会切换权限模式（退出 shell 模式后才看得到），所以这时不按。

## Done when

- 依赖 Node 22，运行 `node --test tests/prompt-editor.test.mjs` 全部通过。
- `herdr-app check mods/prompt-editor` 通过。
- 在真实 Herdr 里，本地和远程的 Claude Code 都能收到多行、含代码块和中文的 Prompt。
- 组词中按 ⌘↩ 不发送。
- 发送途中关窗后再打开，显示「待确认」，并且不会自动重发。
- 浮窗和 Composer 来回切换，草稿和目标都不变。
- Claude Code 终端里打了一半再按 ⌘⇧E，编辑器里出现这段；改几个字后发送，Agent 只收到编辑器里的内容，不等 60 秒。
- 存一个带几个 `{{…}}` 的模板，⌘T 插入后第一个被选中，Tab 依次跳过去填完，发出去的内容正确。
- Shift+Tab 连按一圈，标题栏显示的模式和终端里的一致，草稿没变。
