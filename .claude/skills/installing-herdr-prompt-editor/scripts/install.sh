#!/bin/bash
# 把本地 checkout 的 prompt-editor mod 装进 Mac 上的 Herdr App，并在 keys.json 的 global 段绑定 ⌘⇧E。
# 源码按顺序找：PROMPT_EDITOR_SRC；本 skill 所在的仓库（skill 放在 herdr-prompt-editor 的 .claude/skills/ 下时）；~/herdr-prompt-editor。
# 仓库地址：https://github.com/YuhaoCheng/herdr-prompt-editor
# 可重复运行：文件相同就跳过拷贝；已装的旧版先备份；herdr-app check 不过就回滚。
# 用法：bash install.sh [--force]    --force：⌘⇧E 已绑了别的命令时也替换掉
# 退出码：0 装好；1 check 或 keys.json 失败；2 环境不满足；3 ⌘⇧E 被占用（keys.json 没动）
set -euo pipefail

SKILL=$(cd "$(dirname "$0")/.." && pwd)
HERE=$(cd "$SKILL/../../.." && pwd)
[ -f "$HERE/main.js" ] && [ -f "$HERE/mod.json" ] || HERE=$HOME/herdr-prompt-editor
SRC=${PROMPT_EDITOR_SRC:-$HERE}
APP_HOME=${HERDR_APP_HOME:-$HOME/.config/herdr-app}
DEST=$APP_HOME/mods/prompt-editor
KEYS=$APP_HOME/keys.json
KEY=cmd-shift-e
ACTION=mod.open:prompt-editor
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

# 版本号：v0.2 起写在 JSDoc 头的 " * Version: 0.2.0"，v0.1 是第一行的 "// prompt-editor v0.1"
version() { sed -n -e 's|^ \* Version: \([0-9.]*\).*|v\1|p' -e 's|^// prompt-editor \(v[0-9.]*\).*|\1|p' "$1" 2>/dev/null | head -1 || true; }

[ "$(uname)" = Darwin ] || { echo "只能在装着 Herdr App 的 Mac 上运行（当前是 $(uname)）" >&2; exit 2; }
HERDR=$(command -v herdr-app || echo "$HOME/.local/bin/herdr-app")
[ -x "$HERDR" ] || { echo "找不到 herdr-app：先安装并打开一次 Herdr App" >&2; exit 2; }
[ -f "$KEYS" ] || { echo "没有 $KEYS：先打开一次 Herdr App，让它写出默认配置" >&2; exit 2; }
[ -f "$SRC/main.js" ] || { echo "找不到 prompt-editor 源码：$SRC/main.js。先 git clone https://github.com/YuhaoCheng/herdr-prompt-editor ~/herdr-prompt-editor，或用 PROMPT_EDITOR_SRC 指到已有的 checkout" >&2; exit 2; }

NEW=$(version "$SRC/main.js")
if cmp -s "$SRC/main.js" "$DEST/main.js" && cmp -s "$SRC/mod.json" "$DEST/mod.json"; then
  echo "prompt-editor $NEW 已经装好，跳过拷贝"
else
  BACKUP=
  if [ -e "$DEST/main.js" ]; then
    BACKUP=$(mktemp -d "${TMPDIR:-/tmp}/prompt-editor-backup.XXXXXX")
    cp -p "$DEST/main.js" "$DEST/mod.json" "$BACKUP/" 2>/dev/null || true
    OLD=$(version "$DEST/main.js")
    echo "已有 prompt-editor ${OLD:-（未标版本）}，旧文件备份在 $BACKUP"
  fi
  mkdir -p "$DEST"
  # 先放 main.js 再放 mod.json，免得 Herdr 看到一个没有入口的 mod
  cp "$SRC/main.js" "$DEST/main.js"
  cp "$SRC/mod.json" "$DEST/mod.json"
  if ! "$HERDR" check "$DEST"; then
    if [ -n "$BACKUP" ]; then cp -p "$BACKUP"/* "$DEST/"; else rm -rf "$DEST"; fi
    echo "herdr-app check 没通过，已回滚到安装前的状态" >&2
    exit 1
  fi
  echo "已安装 prompt-editor $NEW 到 $DEST"
fi

STATUS=$(osascript -l JavaScript "$SKILL/scripts/bind-key.js" "$KEYS" "$KEY" "$ACTION" "$FORCE") || STATUS="error:osascript 运行失败"
case $STATUS in
  bound) echo "已在 keys.json 的 global 段绑定 $KEY → $ACTION" ;;
  already) echo "$KEY 已经绑定到 $ACTION" ;;
  replaced:*) echo "$KEY 原来绑的是 ${STATUS#replaced:}，已换成 $ACTION；原功能现在没有快捷键" ;;
  taken:*) echo "$KEY 已经绑了 ${STATUS#taken:}，keys.json 没有改动。确认要替换就加 --force 重跑" >&2; exit 3 ;;
  *) echo "改 keys.json 失败：${STATUS#error:}" >&2; exit 1 ;;
esac

# Herdr 开着时一秒内会重读 keys.json，不合法会写出 keys.error
if [ "$STATUS" != already ]; then
  sleep 1
  if [ -f "$APP_HOME/keys.error" ]; then echo "Herdr 报告 keys.json 有问题：" >&2; cat "$APP_HOME/keys.error" >&2; exit 1; fi
fi
echo "完成：点一下 Claude Code / Codex 所在的终端，按 ⌘⇧E 打开编辑器，⌘↩ 发送，Esc 关闭。"
