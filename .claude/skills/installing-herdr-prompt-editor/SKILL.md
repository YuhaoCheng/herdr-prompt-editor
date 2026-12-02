---
name: installing-herdr-prompt-editor
description: 在 Mac 上安装、更新或重装 Herdr App 的 prompt-editor mod 时使用。这个 mod 是 Warp 风格的 Prompt 编辑器：按 ⌘⇧E 打开，按 ⌘↩ 把 Prompt 发给 Claude Code / Codex。用户说「装 prompt editor」「安装/更新 Prompt 编辑器 mod」「⌘⇧E 编辑器没反应、没装上」，或者要把它部署到 ~/.config/herdr-app/mods 时使用。
---

# 安装 Herdr Prompt Editor

mod 的源码、文档和 node 测试在仓库 https://github.com/YuhaoCheng/herdr-prompt-editor。当前版本为 **v1.1.0**，见 `main.js` 文件头的 `Version:`。功能、用法和实现说明见仓库里的 `RECIPE.md`，版本变化见 `CHANGELOG.md`，依赖的 Herdr 接口实测见 `compatibility.md`。本 skill 只负责安装。

本 skill 有两份，内容相同，改了要两边同步：
- 仓库里的 `.claude/skills/installing-herdr-prompt-editor/`：在仓库里运行时直接装所在仓库的 mod。
- 别处（比如 agent-home）的同名 skill：装 `~/herdr-prompt-editor` 里的 mod。

`scripts/install.sh` 负责全部安装工作：
1. 拷贝 mod，已有旧版本时先备份。源码按顺序找：`PROMPT_EDITOR_SRC`；本 skill 所在的仓库；`~/herdr-prompt-editor`。
2. 跑 `herdr-app check`，不通过就回滚。
3. 在 keys.json 的 global 段绑定 `cmd-shift-e → mod.open:prompt-editor`，用 macOS 自带的 JXA 解析和改写 JSON。

## 在哪台机器上装

只装在**运行 Herdr App 窗口的那台 Mac** 上。Herdr 远程连接的机器（例如跑 Agent 的 Linux VM）不用装，脚本在非 macOS 上会直接以退出码 2 退出。

如果当前会话不在那台 Mac 上，不要在当前机器上安装。告诉用户把 mod 和本 skill 弄到 Mac 上再运行，有两种方式：
- 在 Mac 上 `git clone https://github.com/YuhaoCheng/herdr-prompt-editor ~/herdr-prompt-editor`（已有就 `git -C ~/herdr-prompt-editor pull`），然后运行仓库里自带的这个 skill：`bash ~/herdr-prompt-editor/.claude/skills/installing-herdr-prompt-editor/scripts/install.sh`。
- Mac 连不上 GitHub 时，让用户在 Mac 上执行下面这段命令，通过 Herdr 已有的机器连接把 skill 和 mod 源码拷过去，然后直接安装：
  - 把 `R` 换成本 skill 目录的绝对路径，`P` 换成 mod 仓库在那台机器上的绝对路径。
  - `<机器名>` 用 `hc machine ls` 查，看第一列。

```sh
R=<本 skill 目录的绝对路径>; P=<mod 仓库的绝对路径>; L=~/installing-herdr-prompt-editor
mkdir -p $L/scripts $L/mod
for f in SKILL.md scripts/install.sh scripts/bind-key.js; do
  hc file read --on <机器名> "$R/$f" > "$L/$f"
done
for f in main.js mod.json; do
  hc file read --on <机器名> "$P/$f" > "$L/mod/$f"
done
PROMPT_EDITOR_SRC=$L/mod bash $L/scripts/install.sh; echo "exit=$?"
```

## 步骤

0. 确认 Mac 上有 mod 源码。用的是仓库里的这个 skill，就已经有了；否则要有 `~/herdr-prompt-editor/main.js`，没有就 `git clone https://github.com/YuhaoCheng/herdr-prompt-editor ~/herdr-prompt-editor`。想装最新版，先在仓库里 `git pull`。
1. 运行 `bash <本 skill 目录>/scripts/install.sh`。
2. 根据退出码处理：

| 退出码 | 含义 | 下一步 |
|---|---|---|
| 0 | 已装好，或者已经是这个版本；⌘⇧E 已绑定 | 进入第 3 步 |
| 3 | mod 已装好，但 ⌘⇧E 已被别的命令占用，keys.json 没有改动 | 把输出里的原绑定（例如 `global:pane.split:down`）告诉用户，问是否替换。用户同意后再运行 `bash … install.sh --force`。用户不同意就停在这里，告诉用户 mod 已经装好，但还没有快捷键 |
| 2 | 不是 macOS、没装 Herdr、Herdr 还没打开过（没有 keys.json），或者找不到 mod 源码 | 按输出提示用户 |
| 1 | check 没通过（已回滚），或者 keys.json 改写失败 | 把输出原样转给用户 |

3. 验证：Herdr 开着时，`herdr-app status` 输出里的 `errors` 应为空。然后请用户实际试一下：点一下 Claude Code 所在的终端，按 ⌘⇧E，写一句话，按 ⌘↩。编辑器上方的卡片里出现蓝字「已送达…已开始处理」就算成功。

退出码 3 必须由用户来决定。不要自己加 `--force`，也不要手动编辑 keys.json 绕过：被替换掉的那个功能会失去快捷键。

## 需要告诉用户的事

- **用法**：
  - 先点一下目标 Agent 所在的终端，再按 ⌘⇧E 打开编辑器；目标在打开时就固定下来。
  - 按 Enter 换行，⌘↩ 发送，Esc 关闭；关闭后草稿会保留，每个终端各有一份。
  - 标题栏「停靠到底部」把编辑器变成 Agent 下方的面板，「改为浮窗」变回来；⌘⇧E 沿用上次的模式。
  - 发送结果显示在编辑器上方。出现「待确认」时要先看一眼终端，再选「已收到 / 没收到，重发 / 不发了」，不会自动重发。
  - 第一次发送后会询问是否在本机保存历史。开启后，可在标题栏「历史」中搜索、载入、删除或清空记录。
  - 打开编辑器时会尝试导入 Claude Code / Codex 终端草稿。已有编辑器草稿，或无法判断终端内容是不是 Claude 的灰色输入建议时，会先询问。发送前会尝试清空识别到的输入框。
  - 模板：标题栏「模板」或 ⌘T 打开，可以搜索、插入、把当前内容存为模板。模板里用 `{{提示}}` 标出要填的地方，插入后按 Tab 依次跳过去。
  - 在编辑器里按 Shift+Tab 切换模式（Claude Code 的 auto / manual / accept edits / plan，Codex 的 default / plan），标题栏显示当前模式。
  - 图片：⌘V 粘贴截图或复制的图片、把图片文件拖进编辑区，或点标题栏「添加图片」选文件。图片在正文里显示成 `[图片 #N]`，发送时会传到 Agent 那台机器。
  - Claude Code 弹出 plan 审批框或提问框时，先在终端里选中「Tell Claude what to change」或「Type something.」，再用编辑器发送。
- **快捷键更新**：keys.json 一旦被改过，以后 Herdr 版本新增的默认快捷键就不会再自动合并进来。
- **Claude Code、Codex 以外的 Agent 发送前要自己清空终端输入框**：不读也不清这些 Agent 的输入框。终端里留了没发出去的文字时，hc 最多会等 60 秒，然后把那段文字和 Prompt 一起提交。
- **兼容性**：Linux 沙箱已验证 Claude Code 输入框读写、灰色建议识别和图片上传。macOS 用户曾报告截图工具向剪贴板写入文件路径。直接读剪贴板图片、拖入和选文件对话框仍待 Mac 实测。

## 卸载

1. 删掉 keys.json 里的 `"cmd-shift-e": "mod.open:prompt-editor"`。如果当初替换过别的命令，把原值改回去。
2. 执行 `rm -rf ~/.config/herdr-app/mods/prompt-editor ~/.config/herdr-app/data/prompt-editor`。第二个目录里是草稿、发送记录、历史和设置，删前先确认用户不要了。

## 发布新版本 mod

mod 本身在 herdr-prompt-editor 仓库里改、测、提交；安装流程或这里引用的版本号变化时，同步更新两份 skill。

1. 在仓库里改文件，同步改 `main.js` 文件头的 `Version:`、`RECIPE.md` 的 `**Version:**`、README 的最近更新、`CHANGELOG.md` 和测试里的版本断言。`Created by` 是创建人，不随维护者变化；换人维护就另加 `Maintainer`。
2. 在仓库根目录运行 `node --test tests/prompt-editor.test.mjs`（需要 Node 22）。它用 `tests/fake-host.mjs` 模拟 Herdr 宿主，跑真实的 `main.js`。
3. 在本 skill 目录运行 `bash tests/test_install.sh`，源码的找法和 `install.sh` 一样。这个测试在 Linux 上用替身模拟 macOS 环境，测的是安装流程。
4. 把仓库里的 `main.js`、`mod.json` 拷到一个临时目录，在那里运行 `herdr-app check`。不要直接对仓库跑：check 会往目录里写一个 800KB 的 `gpui-kit.d.ts`。
