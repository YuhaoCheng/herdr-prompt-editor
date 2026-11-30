#!/bin/bash
# install.sh 的流程测试，在 Linux 上跑：用假的 uname / herdr-app / osascript 顶替 macOS 环境。
# osascript 的替身用 node 加载 bind-key.js 里的 merge()，所以 merge 的逻辑是真测；JXA 读写文件那几行只在 Mac 上跑得到。
# 用法：bash tests/test_install.sh
# 需要 prompt-editor 的源码，找法和 install.sh 一样：PROMPT_EDITOR_SRC；本 skill 所在的仓库；~/herdr-prompt-editor。
set -uo pipefail

SKILL=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$SKILL/../../.." && pwd)
[ -f "$REPO/main.js" ] && [ -f "$REPO/mod.json" ] || REPO=$HOME/herdr-prompt-editor
REPO=${PROMPT_EDITOR_SRC:-$REPO}
# 新版本号取自源码的 JSDoc 头，mod 升级时这个测试不用跟着改
NEWV=$(sed -n 's|^ \* Version: \([0-9.]*\).*|v\1|p' "$REPO/main.js" | head -1)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
printf '#!/bin/sh\necho Darwin\n' > "$T/bin/uname"
printf '#!/bin/sh\n[ "$1" = check ] && exit "${FAKE_CHECK:-0}"\nexit 0\n' > "$T/bin/herdr-app"
cat > "$T/bin/osascript" <<'EOF'
#!/bin/sh
# osascript -l JavaScript <file> <args…> 的 node 替身
shift 2
exec node -e '
const fs = require("fs"), vm = require("vm");
const [file, path, key, action, force] = process.argv.slice(1);
const merge = vm.runInNewContext(fs.readFileSync(file, "utf8") + "\n;merge");
const r = merge(fs.readFileSync(path, "utf8"), key, action, force === "1");
if (r.text) fs.writeFileSync(path, r.text);
console.log(r.status);' "$@"
EOF
chmod +x "$T/bin"/*
export PATH="$T/bin:$PATH" TMPDIR="$T"

FAIL=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; FAIL=1; fi; }
reset() {
  rm -rf "$T/app" && mkdir -p "$T/app"
  export HERDR_APP_HOME="$T/app"
  # 模拟 Mac 默认表：⌘⇧E 是向下分屏，terminal 段带控制字符
  printf '%s\n' '{' '  "global": { "cmd-shift-o": "pane.split:right", "cmd-shift-e": "pane.split:down" },' \
    '  "terminal": { "ctrl-left": "send:\u001bb", "cmd-c": "terminal.copy" }' '}' > "$T/app/keys.json"
}
run() { OUT=$(bash "$SKILL/scripts/install.sh" "$@" 2>&1); CODE=$?; }
key() { node -e 'const k=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(JSON.stringify(k[process.argv[2]]?.[process.argv[3]]))' "$T/app/keys.json" "$1" "$2"; }

reset; cp "$T/app/keys.json" "$T/keys.orig"
run
check "⌘⇧E 被占用：退出码 3" '[ $CODE = 3 ]'
check "⌘⇧E 被占用：mod 已装上" 'cmp -s "$REPO/main.js" "$T/app/mods/prompt-editor/main.js"'
check "⌘⇧E 被占用：keys.json 一字未改" 'cmp -s "$T/keys.orig" "$T/app/keys.json"'
check "⌘⇧E 被占用：输出里说清原绑定" '[[ $OUT == *"global:pane.split:down"* ]]'

run --force
check "--force：退出码 0" '[ $CODE = 0 ]'
check "--force：绑定到 prompt-editor" '[ "$(key global cmd-shift-e)" = "\"mod.open:prompt-editor\"" ]'
check "--force：其他绑定不变" '[ "$(key global cmd-shift-o)" = "\"pane.split:right\"" ] && [ "$(key terminal ctrl-left)" = "\"send:\\u001bb\"" ]'
check "--force：控制字符仍是转义写法" 'grep -q "send:\\\\u001bb" "$T/app/keys.json"'

cp "$T/app/keys.json" "$T/keys.bound"
run
check "重跑：退出码 0" '[ $CODE = 0 ]'
check "重跑：跳过拷贝、不动 keys.json" '[[ $OUT == *"跳过拷贝"* ]] && cmp -s "$T/keys.bound" "$T/app/keys.json"'

printf '// prompt-editor v0.1\n// 旧版本\n' > "$T/app/mods/prompt-editor/main.js"
run
check "升级：旧文件备份" 'grep -rqx "// 旧版本" "$T"/prompt-editor-backup.*/main.js'
check "升级：输出新旧版本号（新版本号取自 JSDoc 头的 Version）" '[[ $OUT == *"已有 prompt-editor v0.1"* ]] && [[ $OUT == *"已安装 prompt-editor $NEWV"* ]]'
check "升级：换成新版本" 'cmp -s "$REPO/main.js" "$T/app/mods/prompt-editor/main.js"'

echo "// 旧版本" > "$T/app/mods/prompt-editor/main.js"
FAKE_CHECK=1 run
check "check 失败：退出码 1 并回滚旧文件" '[ $CODE = 1 ] && grep -qx "// 旧版本" "$T/app/mods/prompt-editor/main.js"'

reset
FAKE_CHECK=1 run
check "全新安装 check 失败：目录被删掉" '[ $CODE = 1 ] && [ ! -e "$T/app/mods/prompt-editor" ]'

reset
printf '{ "global": {}, "terminal": { "cmd-shift-e": "send:x" } }\n' > "$T/app/keys.json"
run
check "别的段占用也算：退出码 3" '[ $CODE = 3 ] && [[ $OUT == *"terminal:send:x"* ]]'
run --force
check "--force 后只剩 global 的绑定" '[ "$(key global cmd-shift-e)" = "\"mod.open:prompt-editor\"" ] && [ "$(key terminal cmd-shift-e)" = "undefined" ]'

reset
printf '{ "global": {} }\n' > "$T/app/keys.json"
run
check "没占用：直接绑定" '[ $CODE = 0 ] && [[ $OUT == *"已在 keys.json"* ]]'

reset
echo '{ broken' > "$T/app/keys.json"
cp "$T/app/keys.json" "$T/keys.orig"
run
check "keys.json 坏了：退出码 1、不改文件" '[ $CODE = 1 ] && cmp -s "$T/keys.orig" "$T/app/keys.json"'

reset
rm "$T/app/keys.json"
run
check "没有 keys.json：退出码 2" '[ $CODE = 2 ]'

printf '#!/bin/sh\necho Linux\n' > "$T/bin/uname"
run
check "不是 macOS：退出码 2" '[ $CODE = 2 ] && [[ $OUT == *"Mac"* ]]'

exit $FAIL
