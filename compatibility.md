# prompt-editor 兼容性记录

本文件记录 v0.5.0 依赖的接口，以及每一项在本机实测的结果，日期 2026-11-18。

**测试版本**：
- 主测：Herdr App 0.1.16，跑在 Linux 沙箱里（Xvfb + lavapipe），herdr-core / `hc` 0.1.21。
- 兼容：Herdr App 0.1.11，跑了 `herdr-app check` 和冒烟测试。
- 远程 Agent：用 `hc machine add --via` 模拟的机器 `lab`。

用户日常用的是 Mac 上的 Herdr App。macOS 才有的行为单独列在文末，均未在真机上验证。

## 已实测的接口

| 能力 | 接口 | 0.1.16 | 0.1.11 | 实测结果 |
|---|---|---|---|---|
| 拦截 ⌘↩ | `cx.bind_keys([{keystroke, action, context: "PromptEditor > Input"}])`，外层元素配合 `.key_context("PromptEditor").on_action(...)` | ✅ | 有该 API | 绑定后由我们的 action 处理，编辑器**不再**插入换行。<br>编辑器的 key context 叫 `Input`。<br>`>` 限定只匹配本 mod 里的编辑器，不影响其他输入框。<br>gpui-kit 里 `cmd` 在 Linux 上指 Super 键，所以 Linux 上要另外绑 `ctrl-enter`。 |
| 编辑器内容变化 | `EditorState.on("change")` | ✅ | ✅ | 打字、粘贴、剪切、删除、撤销都会触发。<br>**输入法组词中的预编辑文字不触发 change，但 `value()` 里已经包含预编辑文字。**<br>据此判断组词状态：`value()` 不等于最后一次 change 时的值，就说明正在组词。 |
| 编辑器选区 / 聚焦 / 可撤销替换 | `selected_range` `set_selected_range` `focus` `replace` | ✅ | ❌（只有 value / set_value / on / release） | 用前先判断方法是否存在。<br>0.1.11 上打开后要先点一下编辑区才能输入；载入历史无法用 ⌘Z 撤销。 |
| 打开时锁定目标身份 | `terminals()` | ✅ 有 `created_ms`、`foreground.pid`、`report.app` | 未逐项核对 | 打开时同步拿到指纹。<br>Claude Code 执行 Bash 工具期间，`foreground.pid` 保持不变。 |
| 发送前校验 | `hc get --json -- <地址>` | ✅ | ✅ | 返回字段：`state`、`status{app,state,kind}`、`turn`、`created_ms`、`foreground.pid`。 |
| 读终端屏幕 | `hc read --json --lines 0 -- <地址>` | ✅ | — | 返回 `{complete, how, text}`，`text` 是当前屏幕的纯文本，没有颜色和光标位置。`--lines 0` 只读当前屏幕，不让程序滚动。Agent 输出中也只要约 0.01 秒。 |
| 往终端按键 | `hc keys --json -- <地址> <键…>` | ✅ | — | 按键前**不等**人的草稿（`hc send` 会等）。每键约 30ms；Agent 正在输出时先等约 1.9 秒安静再按。 |
| 条件按键绑定 | `key_context("PeBody pe_fields pe_claude")` + `bind_keys` 的 `context: "pe_fields > Input"` | ✅ | 未测 | 一个 `key_context` 里可以写多个标识符，绑定只在带对应标识符时匹配。不匹配时按键落回编辑器自己的处理。<br>外层多了这一层 context，原来的 `PromptEditor > Input`（⌘↩）照样生效。 |
| 交还按键 | `cx.propagate()` | ❌ 不可用 | — | 在 action handler 里调用后，action 不会交还给编辑器的 Tab，而是冒泡到 Herdr，被当成未知命令，弹出「unknown command」报错 toast。 |
| 编辑器原生 Tab | — | ✅ | — | Tab 在光标处插 2 个空格，多行选区整块缩进 2 格；Shift+Tab 反缩进 2 格。 |
| ⌘T | `bind_keys` 的 `context: "PromptEditor"` | ✅ | — | 焦点在编辑器或面板里的输入框时都能收到。 |
| 输入框里的按键 | `InputState` + 外层 `on_key_down` | ✅ | — | ↑ ↓ Enter Esc 都能冒泡到外层；Enter 还会触发 `submit`。被绑定成 action 的键（Tab、⌘T）不会再出现在 `on_key_down` 里。 |
| focus 事件 | `EditorState.on("focus")`、`InputState.on("focus")` | ❌ 不触发 | — | 重启 App 后也不触发，不能靠它们判断键盘在哪。<br>v0.2 起 Composer 靠它们决定要不要把键盘抢回编辑器，结果在历史搜索框里打第二个字就被抢走。现在面板开着时不抢。 |
| 组词时按 Tab | ibus libpinyin | ✅ | — | 正文里有 `{{…}}`、预编辑文字「你好」还没上屏时按 Tab：不跳占位符，预编辑文字被输入法清掉，正文不变。 |
| 把文件放到 Agent 那台机器 | `hc put --json -- <地址> <本地文件>` | ✅ | — | 返回 `{bytes, path}`，`path` 是终端所在机器上的路径（随终端删除，单个最多 8 MB）。本地和远程都实测过。只写文件，不打字。 |
| 看终端光标 | `run("terminal.select", {terminal, at: "cursor"})` 后读 `terminals()` 的 `selection.end` | ✅ | 未测 | 给出光标所在格子（行从最早的历史算起，列从 0 算）。会在终端里留下一格选区，`terminal.clear_selection` 清掉。要求终端显示在界面上。 |
| 粘贴的不是文字 | `EditorState.on("paste_other")` | ✅ | — | 剪贴板里只有图片时触发，事件体是空的，编辑器内容不变。图片数据要自己读。 |
| 显示图片 | gpui-kit 的 `image(path)` | ✅ | 有该 API | 路径相对 Herdr 的 app 目录（`appHome()`）；`/绝对路径`、`../`、`file://` 都显示不出来。 |
| Herdr 自带的读剪贴板图片 / 选图片 | `feedbackPasteImage()` / `feedbackPickImages()` | ❌ | — | 普通 mod 调用抛 `feedback screenshots are frame-only`。 |
| 发送 | `hc send --json [--if idle\|working] -- <地址> <文本>` | ✅ | ✅ | `--if` 只接受 idle 和 working。<br>结果 `{started, status, turn}`。<br>错误输出到 stderr，格式 `{error:{kind,message,hint}}`。 |
| 调用时限 | `hc(args)` | 30 秒 | 30 秒 | 超时后 reject，报错 `hc took longer than 30 s and was stopped`。<br>此时 core 那边可能**已经或之后才**打字：hc 被中止后，send 在 core 里不一定撤销。 |
| 持久化（跨窗口和面板共享） | `readTextFile` / `writeTextFile(path, text, expected)` + `fs.mkdir` | ✅ | ✅ | 写入是原子替换。<br>`expected` 不匹配会被拒绝，可作为 CAS。<br>**单个文件上限 1 MiB**，读写都受限。<br>`herdr-app check` 期间不允许写 app 目录，`fs.writeFile` 会同步抛错。 |
| 每份 copy 的存储 | `localStorage` | ✅ | ✅ | **每份 copy 各一份。**<br>浮窗反复打开用的是同一份；底部面板是另一份。<br>所以两种模式之间的草稿不能放 localStorage。 |
| `sessionStorage` | — | ✅ | — | 热更新后保留；关窗后再打开就清空了。<br>用它在热更新时保住打开时锁定的目标，没有残留误投的风险。 |
| 生命周期 | `close(cx)` | ✅ | ✅ | 关浮窗、`pane.close` 都会调用。<br>**热更新不调用**；旧版本的 task 会在下一次用到 `cx` 时抛错终止。<br>实测：热更新时正挂起的 `hc` 调用不会再回来（远程 core 冻结中发送，期间热更新，再恢复 core，旧任务没有发送）。send 里每次 await 回来仍先碰一下 cx，防住调用已返回、续延还没跑的那一刻。 |
| 关闭 copy 时挂起的宿主调用 | `exec` / `hc` / `writeTextFile` | ✅ 实测 | — | **永远不会结束**：copy A 发起 `exec sleep 3` 后立即关闭，12 秒后 promise 仍是 pending。<br>所以共享写队列给每一步计时，超过 2 秒没回来就放行后面的写（每个 copy 每秒检查一次）。 |
| 底部 Composer | `run("pane.split", {direction:"down", pane, mod, props})` | ✅ | ✅（命令存在） | 在目标 pane 下方真正嵌入一个 mod pane，不是模拟出来的浮动面板。<br>props 原样保存，Herdr 不注入 pane id。<br>新 pane 自动获得 pane 焦点，但编辑器要延迟一下再 `focus()` 才能接收键盘。<br>**分割比例固定 50/50，没有接口能设置**，用户可以拖动分隔线。 |
| 关闭底部面板 | `run("pane.close", {pane})` | ✅ | ✅ | 会触发 `close()`。 |
| mod pane 的参数 | `init(props, cx)` 的第一个参数 | ❌ 不可靠 | — | mod pane 的 `init` 拿不到 props，要用 `props()` 读。 |
| 键盘焦点 | `EditorState.focus()` + `on("focus"/"blur")` | ✅ | 无 `focus()` | 以下几种情况焦点都不会自动回到编辑器：<br>新 split 出来的 pane；<br>从 Composer 切回浮窗，Herdr 关掉 pane 后焦点落到终端；<br>切走 space 再切回来，pane 是焦点但编辑器不是，而且没有 focus 命令，隐藏期间也不渲染。<br>对策：打开后延迟 150ms 再聚焦一次；渲染时如果 pane 是焦点、但编辑器和搜索框都没有焦点，就把键盘交回编辑器。 |
| 浮窗 Esc | `kind:"window"` 的 overlay | ✅ | ✅ | Esc 交给 mod 处理。<br>组词时按 Esc 只取消组词，不会关窗。 |
| 检测是否在 check 中 | `checking()` | ✅ | ❌ | 不使用；改为 init 里不写文件、不调用 hc。 |

## Claude Code 输入框（v2.1.303，Linux 沙箱实测）

测试夹具是 `tests/fixtures/claude-*.txt`，都是 `hc read` 取到的真实屏幕。

- **位置**：屏幕上最后两条整行 `─` 线之间。线上方的历史消息也以 `❯` 开头，所以只能认最后两条线。起过名字的会话（`/rename` 或自动起名），上面那条线右边会带「 会话名 ─」。
- **首行**：前缀 `❯`+不换行空格；shell 模式是 `!`+不换行空格，用户打的那个 `!` 不显示。
- **续行**：缩进 2 格；空行显示为空串；用户自己的缩进保留在 2 格之后。
- **折行**：英文按词折，断点处的空格被吃掉；中文按字折。内容宽度 = 线宽 - 2。屏幕上分不清软折行和真换行，只能按宽度猜。
- **折叠粘贴**：显示为 `[Pasted text #N +M lines]`，原文取不出来。
- **`!` 开头**：用 `hc send` 发 `!echo …`，Claude Code 进入 shell 模式并直接执行了这条命令。前面加一个空格（` !echo …`）就当普通 Prompt 处理。
- **Agent 工作中**：排队的输入同样显示在这个框里。空框没有灰色占位提示。
- **清空键**：`ctrl+u` 删到行首（已在行首就并上一行），`ctrl+k` 删到行尾（已在行尾就并下一行），空框里按了没有作用。成对按 2×行数+2 次，光标在开头、中间、末尾、多行中间都能清空，折叠粘贴也会被删掉。`backspace` 逐字删太慢（800 键要 25 秒），不用。Ctrl+Y 只能找回最后一次 `ctrl+u` 删掉的那段。
- **权限模式**：在输入框下面那条线之后，一行一个。Shift+Tab 的切换顺序是 auto → manual → accept edits → plan → auto。原文分别是：
  - `⏵⏵ auto mode on (shift+tab to cycle)`
  - `⏸ manual mode on · ? for shortcuts`（没有 `(shift+tab to cycle)`）
  - `⏵⏵ accept edits on (shift+tab to cycle)`（没有 mode）
  - `⏸ plan mode on (shift+tab to cycle)`
  - Agent 工作中时后面接 `· esc to interrupt`。
  - `hc keys` 的键名是 `shift+tab`（`backtab` 不认）。安静时一次按键约 0.04 秒。
  - manual 模式下 Agent 会停在权限确认，状态是 blocked，这时屏幕上没有输入框。
  - shell 模式下状态行换成 `! for shell mode`，看不到模式行；这时按 Shift+Tab 仍会切换权限模式，退出 shell 模式后才看得到。
  - `hc keys` 的帮助写着先等约 3 秒安静再按，也没有像 `hc send` 那样拒绝 blocked 的说明。Agent 工作中按，键可能落进刚弹出的确认框；所以只在 idle / done 时按。确认框里 Shift+Tab 具体起什么作用没有实测。
- **灰色输入建议**（prompt suggestion，用户的 `~/.claude.json` 里 `tengu_prompt_suggestion` 是开的；沙箱用 `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1` 强制打开）：
  - 回合结束约 4 秒后出现在空输入框里，`hc read` 读出来就是 `❯\xa0commit this`，和真打的字没有任何区别。不是每个回合都有。
  - `ctrl+u` / `ctrl+k` 删不掉它；真打的字被清空后，它又会冒出来。
  - 它显示时 `hc send` 照常把我们的文字提交（粘贴会替换掉建议）。
  - 它显示时终端光标停在行首（列 2）；真打了字，光标在字后面（例如打 3 个字是列 5）；真打了字又按 Home，光标也在列 2，分不出来。
- **图片路径**：`hc send` 的文字里带图片路径时，Claude Code 会把路径变成 `[Image #N]` 附件直接看图；路径后面紧跟别的字时，它改用 Read 工具读这个文件。两种都能看到图。
- **清空后发送**：人在终端里打过字后，用 `hc keys` 清空，再 `hc send` 立即投递（0.23 秒）。对照组不清空，`hc send` 被 core 扣住；实验在 6 秒时中止，之后也没有投递。

## Claude Code 的 plan 审批框和提问框（v2.1.303，Linux 沙箱实测）

测试夹具是 `tests/fixtures/claude-plan-*.txt`、`claude-ask-*.txt`。

- **状态**：都是 blocked。plan 审批框 `kind: permission`、`msg: approve plan`；AskUserQuestion 是 `kind: question`、`msg: answer: 问题 (选项 · 选项)`。
- **`hc send` 不加 `--force`**：拒绝，`{"error":{"kind":"blocked","hint":"typing would answer its dialog; … or --force"}}`。
- **选中标记**：选中的选项行以 `❯ N. ` 开头（plan 审批框前面多一个空格），其他选项是空格。
- **可打字的那一项**：选中后打的字直接显示在选项名的位置，没打字时显示选项名本身；折行的续行缩进 5 格以上。
  - plan 审批框：`Tell Claude what to change`，下面一行是 `shift+tab to approve with this feedback`。
  - 提问框：`Type something.`，下面紧跟一条整行 `─` 线，线下是 `Chat about this`。
- **清空**：`ctrl+u` / `ctrl+k` 和输入框里一样能清空这一项，清空后又显示选项名。
- **`hc send --force`**：选中这一项时 0.27 秒投递，结果 `{"started":true,"status":"blocked",…}`。多行文字原样作为修改意见或回答送到（Claude 收到的 tool_result 里两行都在）。
- 在终端里运行 `hc send` 时，文字会被包成 `<hc from="t…">…</hc>`；mod 从 App 发送时不在终端里，没有实测是否也包。

## 已知限制

- **对话框里换选项**：`hc get` + 读屏确认选中了可打字的那一项之后到 `hc send --force` 打字之前，用户在终端里换了选项，文字会打进别的选项（回车可能直接批准 plan）。这段窗口是毫秒级，没有原子条件能防住。
- **身份校验不是原子的**：
  - `hc get` 和 `hc send` 之间存在竞态。
  - 只有 idle 和 working 两种状态能用 `--if` 在 core 里原子复核；done 和 error 状态下有几毫秒的窗口。
  - 指纹是 `created_ms + foreground.pid + app`，能识别「同一个终端里换了一个 Agent 进程」。但如果某个 Agent 把终端前台交给子进程，指纹会变，表现为拒绝发送，这是安全方向的误报。
- **没有幂等 ID**：`hc send` 无法做到「恰好一次」。超时或关窗后的结果一律记为「待确认」，必须由人确认。
- **残留输入会被一起提交（Claude Code 以外的 Agent）**：目标终端里有人没发出去的文字时，`hc send` 最多等 60 秒，然后把它和 Prompt 一起提交。Claude Code 发送前会先清空输入框；认不出输入框时（例如内容太长、首行被顶出屏幕）也会退回这种行为，这时也看不出终端是不是在 shell 模式。
- **清空后才失败**：清空之后发送失败（例如核对时 Agent 已经退出），终端里那段已经删掉了。没有在编辑器里出现过的部分找不回来，Ctrl+Y 只能找回最后一次 `ctrl+u` 删掉的一段。
- **底部面板高度**：只能拖分隔线调整，下次打开会恢复 50/50。
- **同一个 Agent 不开两个编辑器**：Composer 开着时按 ⌘⇧E 会聚焦它，不再开浮窗。<br>判断依据是本模块里 Composer 自己登记的目标；`panes()` 不暴露 props，所以热更新后由 Composer 重新登记。

## macOS 未验证

- `cmd-enter` 绑定在 macOS 上就是 ⌘↩；Linux 上测的是对应的 `ctrl-enter`。
- 用 macOS 输入法组词时 `change` 是否同样不触发，决定了组词保护在 Mac 上是否生效。
- Option+←/→ 是否被编辑器正确处理。
- Mac 上 Claude Code 输入框的样子，以及 `ctrl+u` / `ctrl+k` 清空是否同样有效。解析规则来自 Linux 上的 Claude Code，两边是同一个终端程序，预计相同。
- Mac 上 Claude Code 的灰色建议显示时，终端光标是不是同样停在行首（列 2）。不是的话：建议又会被导入；或者发送时被当成删不掉的真文字而拒发。
- ⌘T、Shift+Tab 在 Mac 上会不会和 Herdr 或系统快捷键冲突。沙箱里 Herdr 的默认快捷键没有 ⌘T（新建 tab 是 ctrl-shift-t）。
- Mac 输入法组词时按 Tab，组词保护（`value()` 和最后一次 change 不一致）是否同样有效。
- macOS 上有的截图工具往剪贴板里放的是图片文件的路径（用户实测：`/private/tmp/.tempData_V2/.new_Clipboard/Clipboard_Screenshot_….png`），⌘V 贴进来的是文字，不触发 `paste_other`。v0.5.1 起按「一次贴进来的只是图片路径」识别。
- macOS 上读剪贴板图片（`osascript` 的 `the clipboard as «class PNGf»`）：截图、浏览器「复制图片」应该都行；Finder 里复制的图片文件，剪贴板里同时有文件名文字，⌘V 会贴进文件名而不是图片，这种要用拖入或「添加图片」。
- macOS 上 ⌘V 粘贴图片是否同样触发 `paste_other`；拖入（`on_drop`）在编辑区上是否收得到；`choose file` 对话框能否弹到前台。
- Mac 上的 `hc` 支不支持 `read`、`keys`、`put` 子命令。不支持的话，发给 Claude Code 时会报「读不到终端屏幕」并拒发。
