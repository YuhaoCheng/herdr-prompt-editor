/**
 * Herdr Prompt Editor
 * Version: 1.1.0
 * Created by: Cheng Rovio
 */
// Prompt 编辑器：⌘⇧E 打开，⌘↩ 发给打开时锁定的那个 Agent，Enter 换行，Esc 关闭（保留草稿）。
// 草稿和发送记录按终端地址存在 data/prompt-editor/v2/<地址>.json（writeTextFile 原子写），各个 copy 共用。
// 发送顺序：记录写盘 → hc get 校验身份 → 写 sending → hc send。结果拿不准一律「待确认」，绝不自动重发。
// 参数用数组交给 hc，不经过 shell。接口实测见同目录 compatibility.md。
// 读输入框、读模式按 app 查 SCREENS 表：claude-code、codex 各一套解析。
// 模板存在 _settings.json，⌘T 打开；正文里有 {{…}} 时 Tab 跳到下一个；目标 Agent 认识模式时（Claude Code、Codex）Shift+Tab 替用户在终端里按一下，切换模式。
// 图片（粘贴、拖入、选文件）先拷到 data/prompt-editor/images/，正文里记成 [图片 #N]；发送时用 hc put 传到 Agent 那台机器，标记换成落地路径。

import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input } from "gpui-base";
import { props, focused, agents, terminals, panes, commands, hc, exec, run, openOverlay, closeOverlay, nextCommand, theme, window as win, appHome, readTextFile, writeTextFile } from "herdr";
import * as fs from "fs/promises";

const VERSION = "1.1.0";
const SEND = "prompt_editor::Send";
const NEXT_FIELD = "prompt_editor::NextField", CYCLE_MODE = "prompt_editor::CycleMode", TEMPLATES = "prompt_editor::Templates";
const MIN_W = 420, MIN_H = 220, MAX_W = 1600, MAX_H = 1000, DEFAULT_SIZE = { w: 720, h: 360 };
// 拖动缩放时临时铺开的透明区域，让指针移出面板后仍能收到 mouse move。
const CAPTURE = 1600;
// hc 返回这些错误时，core 保证什么都没打进终端。
const NOT_TYPED = new Set(["not_found", "machine_unknown", "finished", "blocked", "status_mismatch", "invalid_params", "usage", "config", "cancelled"]);
// 这些状态下同一个 Agent 不能再发新的。
const PENDING = new Set(["validating", "sending", "unknown"]);
// 目标终端里有人没发完的输入时，core 会把 send 最多扣 60 秒再投递。结果未知后这段时间内不许重发。
const HOLD_MS = 65_000;
const SETTINGS = "_settings";
// 历史：每个 Agent 最多 50 条；每个文件留在 writeTextFile 的 1 MiB 上限以内，超了先丢最旧的历史。
const HISTORY_LIMIT = 50, MAX_BYTES = 1_000_000;
const RECORDED = new Set(["started", "submitted", "unknown", "confirmed", "dropped"]);

// 去掉 \r、ESC 等控制字符：没开 bracketed paste 的程序会把 \r 当回车提交，ESC 能拼出转义序列。只留 \n 和 \t。
export function clean(text) {
  return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// Agent 身份：终端创建时间 + 前台进程 pid + 报告的 app。terminals() 的 status 是字符串、report 是对象；hc get 的 status 是对象。
export function fingerprint(t) {
  return { created: t?.created_ms ?? null, pid: t?.foreground?.pid ?? null, app: t?.report?.app ?? (typeof t?.status === "object" ? t?.status?.app : null) ?? null };
}

// 终端里一个字符占几格：中日韩、全角、emoji 占 2 格
function cellWidth(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff)
    || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff)
    || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1;
}
const cells = (s) => [...s].reduce((n, ch) => n + cellWidth(ch), 0);
const wide = (ch) => ch !== undefined && cellWidth(ch) === 2;
const PASTED = /\[(?:Pasted text|Image) #\d+[^\]]*\]/;
// Codex 大段粘贴折叠成 "[Pasted Content N chars]"（从二进制里的文案推的，没实测到屏幕上的样子）
const CODEX_PASTED = /\[Pasted Content \d+ chars?\]/;
const RULE = /^─+(?: [^─]+ ─+)?$/;

// 输入框的续行接回去（实测见 compatibility.md）：屏幕上分不清软折行和真换行，
// 上一行放不下下一行的第一个词（连同词前的空格）就当软折行；中文从宽字符断开处不补空格。
// rows 是输入框的行，第一行已去掉前缀（first 是它剩下的正文），width 是内容宽度（格）。
function joinRows(rows, first, width) {
  let text = first;
  for (let i = 1; i < rows.length; i++) {
    const next = rows[i].slice(2), prev = rows[i - 1], ch = [...next][0];
    const word = wide(ch) ? ch : /^[^\s]*/.exec(next)[0];
    const joined = !wide(ch) && !wide([...prev].at(-1));
    const soft = next !== "" && next[0] !== " " && cells(prev) + (joined ? 1 : 0) + cells(word) > width;
    text += soft ? (joined ? " " : "") + next : "\n" + next;
  }
  return text;
}

// 从 `hc read` 的屏幕文本里认出 Claude Code 的输入框（实测见 compatibility.md）：
// 最后两条整行 ─ 线之间（起过名字的会话，上面那条线右边带「 会话名 ─」），首行以 "❯ "（shell 模式 "! "）开头，续行缩进 2 格，空行是 ""。
// 返回 { text, collapsed（有折叠的粘贴，取不出来）, lines（可见行数）, shell（shell 模式） }；认不出返回 null。
export function claudeInput(screen) {
  const rows = String(screen ?? "").split("\n");
  const rules = rows.flatMap((l, i) => (RULE.test(l) ? [i] : []));
  if (rules.length < 2) return null;
  const [top, bottom] = rules.slice(-2);
  const box = rows.slice(top + 1, bottom);
  const head = /^([❯!]) /.exec(box[0] ?? "");
  if (!head || box.slice(1).some((l) => l !== "" && !l.startsWith("  "))) return null;
  const width = cells(rows[bottom]) - 2;
  let text = joinRows(box, box[0].slice(2), width);
  const collapsed = PASTED.test(text);
  if (collapsed) text = text.split("\n").map((l) => (PASTED.test(l) ? l.replace(new RegExp(` *${PASTED.source} *`, "g"), " ").trim() : l)).join("\n");
  return { text: (head[1] === "!" ? "!" : "") + text, collapsed, lines: box.length, shell: head[1] === "!" };
}

// 编辑器里的图片标记；编号登记在草稿数据的 images 里（编号 → 本地副本路径）
const IMG = /\[图片 #(\d+)\]/g;
const IMG_EXT = /\.(png|jpe?g|gif|webp)$/i;
// 读剪贴板里的图片，写到参数给的路径。脚本是固定的，路径作为参数传入，不拼进脚本。
// macOS：输出 ok 表示写好了，none 表示剪贴板里没有图片。
const MAC_CLIP = ["on run argv", "try", "set png to the clipboard as «class PNGf»", "on error", "return \"none\"", "end try",
  "set fh to open for access POSIX file (item 1 of argv) with write permission", "set eof of fh to 0", "write png to fh", "close access fh", "return \"ok\"", "end run"];
// Linux：X11 用 xclip，Wayland 用 wl-paste；写出空文件就算没有图片
const LINUX_CLIP = 'xclip -selection clipboard -t image/png -o > "$1" 2>/dev/null || wl-paste --type image/png > "$1" 2>/dev/null; test -s "$1" || { rm -f "$1"; exit 1; }';
const MAC_PICK = ["tell me to activate", "set picked to choose file of type {\"public.image\"} with prompt \"选择要发给 Agent 的图片\" with multiple selections allowed",
  "set out to \"\"", "repeat with f in picked", "set out to out & POSIX path of f & linefeed", "end repeat", "return out"];
const osa = (lines) => lines.flatMap((l) => ["-e", l]);

// 粘贴进来的整段只是一个或几个图片文件的路径（每行一个；可以是 file:// 地址、带引号、空格用 \ 转义）就返回这些路径，否则 null。
// macOS 上有的截图工具往剪贴板里放的是图片文件的路径而不是图片本身，⌘V 只会贴进一串路径文字。
function imagePaths(chunk) {
  const lines = chunk.trim().split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const paths = lines.map((l) => {
    let p = l.replace(/^(['"])(.*)\1$/, "$2");
    if (p.startsWith("file://")) { try { p = decodeURIComponent(p.slice(7)); } catch { return null; } }
    p = p.replace(/\\ /g, " ");
    return p.startsWith("/") && IMG_EXT.test(p) ? p : null;
  });
  return lines.length && paths.every(Boolean) ? paths : null;
}

// 这次 change 插进来的那一段：比较前后两次的内容，去掉相同的开头和结尾
function inserted(before, now) {
  let a = 0;
  while (a < before.length && a < now.length && before[a] === now[a]) a++;
  let z = 0;
  while (z < before.length - a && z < now.length - a && before[before.length - 1 - z] === now[now.length - 1 - z]) z++;
  return { at: a, text: now.slice(a, now.length - z) };
}

// 输入框下面那条线之后的模式行（实测见 compatibility.md）：
// "⏵⏵ auto mode on (shift+tab to cycle)"、"⏸ manual mode on · ? for shortcuts"、"⏵⏵ accept edits on (shift+tab to cycle)"。
// 返回「图标 名称」；认不出输入框或看不到模式行（shell 模式、补全菜单顶掉了状态行）返回 null，不猜。
export function claudeMode(screen) {
  if (!claudeInput(screen)) return null;
  const rows = String(screen).split("\n");
  const bottom = rows.flatMap((l, i) => (RULE.test(l) ? [i] : [])).at(-1);
  for (const l of rows.slice(bottom + 1)) {
    const m = /^\s+(\S+)\s+([a-z][a-z ]*?) on(?:\s|$)/.exec(l);
    if (m) return `${m[1]} ${m[2]}`;
  }
  return null;
}

// 对话框里选中的是不是可以直接打字的那一项（实测见 compatibility.md）。选中行是 "❯ N. …"（plan 审批框前面多一个空格），
// 打的字显示在选项名的位置，折行的续行缩进 5 格以上。可打字的那一项：plan 审批框的「Tell Claude what to change」，
// 下面跟一行 "shift+tab to approve with this feedback"；提问框的「Type something.」，下面紧跟一条整行 ─ 线。
// 返回 { empty（还没打字）, lines（占几行） }；选中的不是这一项返回 null。
const FEEDBACK = "shift+tab to approve with this feedback";
const TYPE_HINTS = new Set(["Tell Claude what to change", "Type something."]);
const OPTION = /^ ?❯ \d+\. /;
export function claudeTypeOption(screen) {
  const rows = String(screen ?? "").split("\n");
  const at = rows.flatMap((l, i) => (OPTION.test(l) ? [i] : [])).at(-1) ?? -1;
  if (at < 0) return null;
  let end = at + 1;
  while (/^ {5,}\S/.test(rows[end] ?? "") && !rows[end].includes(FEEDBACK)) end++;
  if (!rows[end]?.includes(FEEDBACK) && !RULE.test(rows[end] ?? "")) return null;
  return { empty: end === at + 1 && TYPE_HINTS.has(rows[at].replace(OPTION, "").trimEnd()), lines: end - at };
}

// ---------- Codex（v0.172.0，Linux 沙箱实测，见 compatibility.md） ----------
// 输入框没有 ─ 线。状态区固定是两行：模型行 "  GPT-6.2-Sol default · ~/agent-home"（带回合标题时后面接 " · …"），
// 和它下面补白到行宽的提示行 "  ← for agents · ? for shortcuts"；Plan 模式 / 工作中的状态跟在提示行右边。
// 空框显示灰色占位 "› Ask Codex to do anything"，屏幕上和真打的一样；但这时提示行还在，一打字提示行就被顶掉。
// 续行缩进 2 格，空行是 ""；内容宽度 = 屏幕最宽一行 - 2（实测 200 列时内容 197 格）。
const CODEX_PLACEHOLDER = "Ask Codex to do anything";
// --lines 0 只读当前屏幕，行尾补白到终端宽度
const screenWidth = (rows) => Math.max(0, ...rows.map(cells));
const CODEX_MODEL = /^ {2}(?!←)\S.* · /;   // 提示行以 "←" 开头，不算模型行
const CODEX_FOOT = /for agents|for shortcuts|esc to interrupt|esc again to edit|Plan mode \(shift\+tab to cycle\)|⚠ \d+ warning/;

// 认出 Codex 的输入框；认不出（审批框、提问框、补全菜单把状态区顶掉了）返回 null，返回值和 claudeInput 同形。
// 从下往上跳过空行和提示行找到模型行；模型行上面隔一个空行是输入框：往上跳过续行，第一行一定是 "› " 开头。
export function codexInput(screen) {
  const rows = String(screen ?? "").split("\n");
  let at = rows.length - 1;
  while (at >= 0 && (rows[at].trim() === "" || (CODEX_FOOT.test(rows[at]) && !CODEX_MODEL.test(rows[at])))) at--;
  if (at < 1 || !CODEX_MODEL.test(rows[at]) || rows[at - 1] !== "") return null;   // 模型行，上面必须是空行
  let head = at - 2;
  while (head > 0 && (rows[head] === "" || rows[head].startsWith("  "))) head--;   // 续行（两格开头）和空行
  if (!(rows[head] ?? "").startsWith("› ")) return null;
  const box = rows.slice(head, at - 1);
  while (box.at(-1) === "") box.pop();
  const text = joinRows(box, box[0].slice(2), screenWidth(rows) - 2);
  const empty = text === CODEX_PLACEHOLDER || /^\s*$/.test(text);   // 占位文字当空框
  return { text: empty ? "" : text, collapsed: CODEX_PASTED.test(text), lines: box.length, shell: false };
}

// Codex 的模式：Plan 模式随时看得到（提示行右侧那一段，即使打字、工作中也在）；普通模式只有提示行还在时（空框）才看得到，
// 打字后提示行被右侧状态顶掉，返回 null —— 不猜 default。
export function codexMode(screen) {
  const rows = String(screen).split("\n");
  if (rows.slice(-2).some((l) => /Plan mode/.test(l))) return "⏸ plan mode";
  return codexInput(screen)?.text === "" && rows.slice(-2).some((l) => /for shortcuts/.test(l)) ? "default" : null;
}

// 能读屏的 Agent：input 认输入框，mode 认模式（没有就不能 Shift+Tab），suggest：空框里会不会显示删不掉的灰色建议。
// 不在表里的 Agent 退回 v0.2 的行为：不读屏、不按键，底部提醒终端里没发完的字会被一起提交。
const SCREENS = {
  "claude-code": { input: claudeInput, mode: claudeMode, suggest: true, dialog: (s) => s.kind === "question" || s.msg === "approve plan", option: claudeTypeOption },
  codex: { input: codexInput, mode: codexMode, suggest: false },
};

// 模板里用 {{提示}} 或 {{}} 标出要填的地方，不跨行。偏移是 UTF-16，和编辑器的 selected_range 一致。
const FIELD = /\{\{[^{}\n]*\}\}/g;
export function fields(text) {
  return [...text.matchAll(FIELD)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

// Tab：光标后面的下一个占位符，到头绕回第一个；没有占位符返回 null
export function nextField(text, sel) {
  const all = fields(text);
  return all.find((f) => f.start >= sel.end) ?? all[0] ?? null;
}

function hcError(r) {
  try { return JSON.parse(r.stderr || r.stdout).error ?? null; } catch { return null; }
}
// UTF-8 字节数（writeTextFile 按字节限 1 MiB）
function bytes(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? (i++, 4) : 3;
  }
  return n;
}
// 历史里的时间：月-日 时:分
function when(ms) {
  const d = new Date(ms), p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const definite = (text, reason) => Object.assign(new Error(text), { definite: true, reason });

// ---------- 存储：模块级，浮窗和底部面板（不同 copy）共用 ----------
const cache = new Map();      // 地址 → 数据
const onDisk = new Map();     // 路径 → 上次读到或写入的文本，作 writeTextFile 的 expected
const inflight = new Set();   // 本模块里正在发送的地址
let queue = Promise.resolve();
// 正在写的那一步。实测：发起调用的 copy 关掉后，它挂起的宿主调用永远不会结束；写了太久的就放行后面的写，别让所有 copy 都卡住。
let head = null;
const STUCK_MS = 2000;
// 本版本模块开始运行的时间，写进每个文件。热更新后的新模块更大；写盘冲突时旧模块据此让路。
const GEN = Date.now();
function unstick() {
  if (head && Date.now() - head.since > STUCK_MS) { head.release(); head = null; }
}

const dir = () => `${appHome()}/data/prompt-editor/v2`;
const imgDir = () => `${appHome()}/data/prompt-editor/images`;
const fileOf = (address) => `${dir()}/${encodeURIComponent(address)}.json`;

async function loadData(address) {
  if (cache.has(address)) return cache.get(address);
  const path = fileOf(address);
  const text = await readTextFile(path).catch(() => null);
  if (cache.has(address)) return cache.get(address);
  onDisk.set(path, text);
  let saved = null;
  try { saved = text ? JSON.parse(text) : null; }
  catch { writeTextFile(`${path}.corrupt-${Date.now()}`, text, null).catch(() => {}); }   // 坏文件另存一份再重来
  if (address === SETTINGS) {
    // 模式和浮窗尺寸也放这里：不同 copy 的 localStorage 不共享
    cache.set(address, { history: null, mode: "window", size: null, templates: [], ...saved });
    return cache.get(address);
  }
  // v0.1 的草稿在浮窗 copy 的 localStorage 里；v2 文件还没有时读进来，旧键不删，回滚 v0.1 还能用
  const v1 = text === null ? localStorage.getItem(`draft:${address}`) : null;
  const d = { v: 2, address, draft: v1 ?? "", attempt: null, history: [], images: {}, ...saved };
  // 上一个进程/版本没走完的发送：校验途中断的肯定没发；发送途中断的不知道发没发。
  const a = d.attempt;
  if (a?.status === "validating") Object.assign(a, { status: "failed", lastError: "校验途中中断，没有发送" });
  if (a?.status === "sending" && !inflight.has(address)) Object.assign(a, { status: "unknown", lastError: "发送途中窗口关闭或 mod 重载" });
  cache.set(address, d);
  return d;
}

// 序列化，超过上限先丢最旧的历史；只剩草稿和发送记录还超就报错（内存里的草稿还在）。
function fit(d) {
  let text = JSON.stringify(d);
  while (bytes(text) > MAX_BYTES && d.history?.length) { d.history.pop(); text = JSON.stringify(d); }
  if (bytes(text) > MAX_BYTES) throw new Error("要保存的内容超过 1 MiB，存不下");
  return text;
}

// 只在用户开了历史时记；同一次发送（同一个 id）只有一条，状态跟着更新。
function record(d, a) {
  if (cache.get(SETTINGS)?.history !== true || !RECORDED.has(a.status)) return;
  d.history = [{ id: a.id, address: a.address, app: a.app, time: a.createdAt, text: a.prompt, status: a.status }, ...d.history.filter((h) => h.id !== a.id)]
    .sort((x, y) => y.time - x.time).slice(0, HISTORY_LIMIT);
}

async function write(address) {
  const path = fileOf(address), d = cache.get(address);
  d.gen = GEN;
  const text = fit(d);
  await fs.mkdir(dir(), { recursive: true });
  try { await writeTextFile(path, text, onDisk.get(path) ?? null); }
  catch (e) {
    if (!/changed outside/.test(String(e))) throw e;
    const now = await readTextFile(path);
    let gen = 0;
    try { gen = JSON.parse(now)?.gen ?? 0; } catch {}
    if (gen > GEN) throw new Error("编辑器已经更新到新版本，这个旧窗口不再保存，请关掉重开");
    // 别处改过这个文件（手动编辑、更早版本的 mod）：以内存为准覆盖
    await writeTextFile(path, text, now);
  }
  onDisk.set(path, text);
}

// 按调用顺序串行写；写的是写入那一刻内存里的最新数据。
function save(address) {
  unstick();
  const p = queue.then(() => new Promise((resolve, reject) => {
    const me = head = { since: Date.now(), release: () => reject(new Error("写盘一直没有完成，已放弃这一次")) };
    write(address).then(resolve, reject).finally(() => { if (head === me) head = null; });
  }));
  queue = p.catch(() => {});
  return p;
}

// 一个 tab 里最多一个 Composer：props 不进 panes()，靠 tab 认自己。
const composerIn = (tab) => panes().find((x) => x.mod === "prompt-editor" && x.tab === tab);
// tab → 那个 Composer 正在编辑的终端地址（本模块里活着的 Composer 自己登记）
const composerTarget = new Map();

let keysBound = false;
function bindKeys(cx) {
  if (keysBound) return;
  keysBound = true;
  // 编辑器自己把 secondary-enter 当「换行 + submit」。同一个 Input 上下文里后绑的优先，⌘↩ 就只触发我们的 action。
  const keys = win()?.platform === "macos" ? ["cmd-enter"] : ["cmd-enter", "ctrl-enter"];
  cx.bind_keys(keys.map((keystroke) => ({ keystroke, action: SEND, context: "PromptEditor > Input" })));
  // Tab 只在正文里有 {{…}} 时归我们（编辑器外层的 key_context 带 pe_fields），Shift+Tab 只在目标 Agent 认识模式时归我们（pe_mode）；
  // 其余时候这两个键还是编辑器自己的缩进 / 反缩进。不能在 handler 里 cx.propagate() 交还：实测 action 会冒泡到 Herdr，被当成未知命令报错。
  cx.bind_keys([
    { keystroke: "tab", action: NEXT_FIELD, context: "pe_fields > Input" },
    { keystroke: "shift-tab", action: CYCLE_MODE, context: "pe_mode > Input" },
    ...(win()?.platform === "macos" ? ["cmd-t"] : ["cmd-t", "ctrl-t"]).map((keystroke) => ({ keystroke, action: TEMPLATES, context: "PromptEditor" })),
  ]);
}

export default class PromptEditor extends View {
  // 两种 copy：浮窗（mod.json 的 overlay，props 里有 overlay）和底部 Composer（pane.split 出来的 mod pane，props.mode = "composer"）。
  init(_props, cx) {
    // 实测 mod pane 的 init 参数不一定带 props，以 props() 为准
    const p = props() ?? _props;
    bindKeys(cx);
    this.unstickTask = cx.timer.every(1000, unstick);
    this.handle = cx.focus_handle();
    this.composer = p?.mode === "composer";
    this.size = { ...DEFAULT_SIZE };
    // ⌘⇧E 直接打开的浮窗（不是热更新、也不是从 Composer 切过来的）要按偏好决定是否改开 Composer
    let byShortcut = false;
    // 新打开的才从终端输入框导入：热更新（sessionStorage 还在）和切换模式都不算
    this.fresh = !p?.fromSwitch && !sessionStorage.getItem(this.composer ? "seen" : "target");
    if (this.composer) {
      sessionStorage.setItem("seen", "1");
      this.target = p.target;
      composerTarget.set(p.tab, p.target?.address);
    } else {
      // 热更新留下的 > 从 Composer 切过来时带的 > 当前焦点
      this.target = JSON.parse(sessionStorage.getItem("target") ?? "null") ?? p?.target ?? null;
      if (!this.target && this.toggleComposer()) return;
      byShortcut = !this.target;
      this.target ??= this.pick();
      // 同一个 Agent 已经开着 Composer：去那边编辑，不开第二个编辑器（两边各存一份草稿会互相覆盖）
      const at = byShortcut && this.target && panes().find((x) => x.terminal === this.target.address);
      const existing = at && composerTarget.get(at.tab) === this.target.address && composerIn(at.tab);
      if (existing) {
        this.closed = true;
        run("pane.focus", { pane: existing.pane });
        closeOverlay(props().overlay);
        return;
      }
    }
    this.msg = this.target ? null : { level: "error", text: "当前焦点不是 Agent 终端：先点一下 Claude Code / Codex 所在的终端，再按快捷键打开。" };
    if (!this.target) return this.handle.focus();
    this.scr = SCREENS[this.target.app] ?? null;
    if (!this.composer) sessionStorage.setItem("target", JSON.stringify(this.target));
    cx.spawn(async (cx) => {
      for (;;) if ((await nextCommand()) === "focus" && !this.closed) this.ed?.focus?.();
    });
    // 草稿读出来以后才建编辑器：读完之前关掉也不会拿空内容覆盖磁盘上的草稿
    const address = this.target.address;
    const ready = (s, d, cx) => {
      if (byShortcut && s.mode === "composer" && this.openComposer()) return;
      if (s.size) this.size = { ...s.size };
      this.attach(d, cx);
    };
    if (cache.has(address) && cache.has(SETTINGS)) return ready(cache.get(SETTINGS), cache.get(address), cx);
    cx.spawn(async (cx) => {
      const s = await loadData(SETTINGS);
      const d = await loadData(address);
      if (this.closed) return;
      ready(s, d, cx);
      cx.notify();
    });
  }

  attach(d, cx) {
    const draft = d.draft ?? "";
    this.ed = EditorState.new({ language: "markdown", value: draft, soft_wrap: true, line_numbers: false, folding: false, font_size: 14 });
    // 最后一次 change 时的内容。value() 和它不一样，说明输入法预编辑的字还没上屏。
    this.synced = draft;
    this.ed.on("change", (_e, cx) => {
      const before = this.synced;
      this.synced = this.ed.value();
      // 一次贴进来的只是图片文件的路径：换成图片（打字是一个字一个字进来的，不会触发）
      const chunk = inserted(before, this.synced);
      const paths = chunk.text.length > 1 && imagePaths(chunk.text);
      if (paths) cx.spawn(async (cx) => this.pastePaths(paths, chunk, cx));
      this.saveTask?.cancel();
      this.saveTask = cx.timer.after(300, () => this.saveDraft());
      cx.notify();
    });
    this.ed.on("focus", () => { this.edFocused = true; });
    this.ed.on("paste_other", (_e, cx) => cx.spawn(async (cx) => this.pasteImage(cx)));
    this.ed.on("blur", () => { this.edFocused = false; });
    const sel = d.sel && d.sel.end <= draft.length ? d.sel : { start: draft.length, end: draft.length };
    this.ed.set_selected_range?.(sel);
    this.ed.focus ? this.ed.focus() : this.handle.focus();
    // 再晚一点聚焦一次：新 split 出来的 pane 要等它拿到焦点；从 Composer 切回浮窗时，Herdr 关掉 pane 后会把焦点挪到终端上
    this.focusTask = cx.timer.after(150, () => { if (!this.closed) this.ed.focus?.(); });
    if (this.scr) cx.spawn(async (cx) => this.importBox(cx));
  }

  // 读目标终端当前屏幕里的输入框（这个 Agent 不认识输入框时返回 null），顺便刷新标题栏显示的模式
  async readBox() {
    return this.scr ? this.scr.input(await this.readScreen()) : null;
  }

  async readScreen() {
    const r = await hc(["read", "--json", "--lines", "0", "--", this.target.address]);
    if (r.code !== 0) throw new Error(hcError(r)?.message ?? (r.stderr.trim() || `hc 退出码 ${r.code}`));
    const screen = JSON.parse(r.stdout).text;
    this.agentMode = this.scr?.mode?.(screen) ?? null;
    return screen;
  }

  // 打开时读一次屏：标题栏显示当前模式；新打开的（不是热更新、切换模式）再把终端输入框里打了一半的那段带进来：
  // 编辑器是空的就直接导入（可撤销），否则让用户选
  async importBox(cx) {
    let box;
    try { box = await this.readBox(); } catch { return; }
    if (this.closed) return;
    try { cx.notify(); } catch { return; }   // 热更新后的旧任务停在这里
    if (!this.fresh || !box || (!box.text && !box.collapsed)) return;
    // 框里的字可能是真打的，也可能是 Claude 灰色的输入建议（hc read 分不出颜色）。建议显示时终端光标停在框首，真打的字光标在字后面。
    // 只认单行：多行的字光标停在某一行行首也是列 2，分不出来，当作「不知道」
    // Codex 没有这种建议，空框的占位文字已经认掉了，不用再看光标
    const atStart = this.scr.suggest && box.text ? await this.cursorAtStart(cx).then((v) => (v && box.lines > 1 ? null : v)) : false;
    if (this.closed) return;
    try { cx.notify(); } catch { return; }
    if (atStart) return;
    const now = this.ed.value();
    if (!box.text || box.text === now) {
      if (!box.collapsed) return;
      this.imported = { mode: "info", collapsed: true };
    } else if (now === "" && this.synced === "" && atStart === null) {
      this.imported = { mode: "ask", text: box.text, collapsed: box.collapsed };
    } else if (now === "" && this.synced === "") {
      this.imported = { mode: "auto", text: box.text, collapsed: box.collapsed, before: now };
      this.replaceAll(box.text);
    } else this.imported = { mode: "choose", text: box.text, collapsed: box.collapsed };
    try { cx.notify(); } catch {}
  }

  // 终端光标是否停在输入框行首（列 2，紧跟 "❯ "）。借 Herdr 的选区读光标：选中光标那一格，读完就清掉。
  // 返回 null：读不到（这个 Herdr 没有 terminal.select，或终端没显示在界面上）。
  async cursorAtStart(cx) {
    const terminal = this.target.address;
    if (!commands().some((c) => c.name === "terminal.select")) return null;
    const sel = () => terminals().find((x) => x.address === terminal)?.selection;
    run("terminal.clear_selection", { terminal });
    run("terminal.select", { terminal, at: "cursor" });
    let s = null;
    try {
      for (let i = 0; i < 10 && !s && !this.closed; i++) { await cx.sleep(50); s = sel(); }
    } finally {
      run("terminal.clear_selection", { terminal });
    }
    return s ? s.end.col === 2 : null;
  }

  takeImport(how, cx) {
    const m = this.imported;
    this.imported = null;
    if (how === "undo") this.replaceAll(m.before);
    if (how === "replace") this.replaceAll(m.text);
    if (how === "append") {
      const cur = this.ed.value().replace(/\s+$/, "");
      this.replaceAll(cur ? `${cur}\n\n${m.text}` : m.text);
    }
    cx.notify();
  }

  // 发送前把 Claude Code 终端输入框里没发出去的字清掉，免得和这次的 Prompt 拼在一起提交。
  // 只按 ctrl+u（删到行首，在行首就并上一行）和 ctrl+k（删到行尾，在行尾就并下一行），每行最多 4 下就清空，空框按了也没事。
  // 返回 false：没按键（框是空的，或认不出输入框：被弹窗挡住、输入太长顶出屏幕，照旧发送）；"cleared"：清掉了真打的字；
  // "suggestion"：框里只剩 Claude 的灰色建议。按键对建议不起作用，真打的字却一按就删，所以按键前后一字不差就是建议，发送时会被我们的文字替换掉。
  async clearBox(live, cx) {
    const fail = (why) => definite(`${why}，没有发送。草稿已保留。`);
    const read = async () => {
      const box = await this.readBox().catch((e) => { throw fail(`读不到终端屏幕：${e.message ?? e}`); });
      if (!live()) throw new Error("stale");
      return box;
    };
    let box = await read();
    if (box?.shell) throw definite(`终端里的 ${this.target.name} 在 shell 模式（输入框开头是 !），发出去会被当成命令执行，没有发送。先在终端里退出 shell 模式再发，草稿已保留。`);
    if (!box || (!box.text && !box.collapsed)) return false;
    let cleared = false;
    for (let round = 0; round < 2; round++) {
      const before = box.text;
      const keys = Array.from({ length: 2 * box.lines + 2 }, () => ["ctrl+u", "ctrl+k"]).flat();
      const r = await hc(["keys", "--json", "--", this.target.address, ...keys]).catch((e) => { throw fail(`清空终端输入框失败：${e.message ?? e}`); });
      if (!live()) throw new Error("stale");
      if (r.code !== 0) throw fail(`清空终端输入框失败：${hcError(r)?.message ?? r.stderr.trim()}`);
      await cx.sleep(150);   // 等屏幕刷新
      box = await read();
      if (!box) throw fail("清空后认不出终端输入框");
      if (!box.text && !box.collapsed) return "cleared";
      if (box.text === before && !box.collapsed) {
        // 按键没动它：多半是建议。光标停在行首才算数；光标在字上说明是真打的字没删掉（例如 vim 普通模式）。看不到光标时按建议处理
        const atStart = box.lines === 1 ? await this.cursorAtStart(cx) : false;
        if (!live()) throw new Error("stale");
        if (atStart === false) break;
        return cleared ? "cleared" : "suggestion";
      }
      cleared = true;
    }
    throw fail("终端输入框没能清空");
  }

  // 对话框里可打字的那一项已经有字：同样按 ctrl+u / ctrl+k 清掉（实测能清空）。清干净没有，由发送前的再次核对确认。
  async clearOption(option, live, cx) {
    if (option.empty) return false;
    const fail = (why) => definite(`清空对话框里那一项失败：${why}，没有发送。草稿已保留。`);
    const keys = Array.from({ length: 2 * option.lines + 2 }, () => ["ctrl+u", "ctrl+k"]).flat();
    const r = await hc(["keys", "--json", "--", this.target.address, ...keys]).catch((e) => { throw fail(e.message ?? e); });
    if (!live()) throw new Error("stale");
    if (r.code !== 0) throw fail(hcError(r)?.message ?? r.stderr.trim());
    await cx.sleep(150);   // 等屏幕刷新
    return "cleared";
  }

  // 在光标处插入 [图片 #N]，登记 N → 本地副本，和草稿一起存
  registerImage(path) {
    const d = this.data();
    d.images ??= {};
    const n = Math.max(0, ...Object.keys(d.images).map(Number)) + 1;
    d.images[n] = path;
    return n;
  }

  insertImage(path, cx) {
    const mark = `[图片 #${this.registerImage(path)}]`;
    if (this.ed.replace) this.ed.replace(mark);
    else { const cur = this.ed.value(); this.setText(cur ? `${cur} ${mark}` : mark); }   // 0.1.11 没有选区接口：追加到末尾
    cx.notify();
  }

  // ⌘V 粘贴的不是文字（编辑器发 paste_other）：把剪贴板里的图片存成 PNG
  async pasteImage(cx) {
    const dest = `${imgDir()}/${newId()}.png`;
    const mac = win()?.platform === "macos";
    const ok = await exec("mkdir", ["-p", imgDir()])
      .then(() => (mac ? exec("osascript", [...osa(MAC_CLIP), dest]) : exec("sh", ["-c", LINUX_CLIP, "sh", dest])))
      .then((r) => (mac ? r.stdout.trim() === "ok" : r.code === 0), () => false);
    if (this.closed) return ok && exec("rm", ["-f", "--", dest]).catch(() => {});
    if (!ok) return this.say("warn", mac ? "剪贴板里没有能读出来的图片。" : "剪贴板里没有能读出来的图片（Linux 上要装 xclip 或 wl-paste）。", cx);
    this.insertImage(dest, cx);
  }

  // 贴进来的是图片文件的路径：各拷一份到 images/，再把那段路径换成标记。
  // 有一个拷不过来（这台电脑上没有这个文件，例如远程机器上的路径）就整段当普通文字留着。
  async pastePaths(paths, chunk, cx) {
    await exec("mkdir", ["-p", imgDir()]).catch(() => {});
    const copies = [];
    const drop = () => copies.length && exec("rm", ["-f", "--", ...copies]).catch(() => {});
    for (const src of paths) {
      const dest = `${imgDir()}/${newId()}${IMG_EXT.exec(src)[0].toLowerCase()}`;
      const r = await exec("cp", ["--", src, dest]).catch(() => ({ code: 1 }));
      if (r.code !== 0) return drop();
      copies.push(dest);
    }
    const v = this.closed ? null : this.ed.value();
    // 贴完之后编辑器又改过、那段路径已经不在原处：不动正文
    if (v?.slice(chunk.at, chunk.at + chunk.text.length) !== chunk.text) return drop();
    const [lead] = /^\s*/.exec(chunk.text), [trail] = /\s*$/.exec(chunk.text);
    const marks = lead + copies.map((p) => `[图片 #${this.registerImage(p)}]`).join(" ") + trail;
    const range = { start: chunk.at, end: chunk.at + chunk.text.length };
    if (this.ed.replace && this.ed.set_selected_range) { this.ed.set_selected_range(range); this.ed.replace(marks); }
    else this.setText(v.slice(0, range.start) + marks + v.slice(range.end));
    cx.notify();
  }

  // 拖进来的、选中的文件：只收图片，各拷一份到 images/ 再插入标记
  async addFiles(paths, cx) {
    const pics = paths.filter((p) => IMG_EXT.test(p));
    if (!pics.length) return this.say("warn", "只能添加 png、jpg、gif、webp 图片。", cx);
    await exec("mkdir", ["-p", imgDir()]).catch(() => {});
    for (const src of pics) {
      const dest = `${imgDir()}/${newId()}${IMG_EXT.exec(src)[0].toLowerCase()}`;
      const r = await exec("cp", ["--", src, dest]).catch((e) => ({ code: 1, stderr: String(e.message ?? e) }));
      if (this.closed) return exec("rm", ["-f", "--", dest]).catch(() => {});
      if (r.code !== 0) { this.say("error", `${src} 拷不过来：${r.stderr.trim()}`, cx); continue; }
      this.insertImage(dest, cx);
    }
  }

  // 标题栏「添加图片」：macOS 用 osascript 弹系统的文件选择框，Linux 用 zenity；取消就什么都不做
  pickImages(cx) {
    const mac = win()?.platform === "macos";
    cx.spawn(async (cx) => {
      const r = await (mac ? exec("osascript", osa(MAC_PICK), { timeout: 600000 })
        : exec("zenity", ["--file-selection", "--multiple", "--separator=\n", "--file-filter=图片 | *.png *.jpg *.jpeg *.gif *.webp"], { timeout: 600000 }))
        .catch((e) => ({ code: -1, stderr: String(e.message ?? e) }));
      if (this.closed) return;
      if (r.code === -1) return this.say("error", `打不开文件选择框：${r.stderr}${mac ? "" : "（Linux 上要装 zenity）"}`, cx);
      const paths = r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
      if (paths.length) await this.addFiles(paths, cx);
    });
  }

  // Shift+Tab：替用户在终端里按一下 Shift+Tab，切换 Agent 的模式（Claude Code 的权限模式，Codex 的 default / plan）。草稿不动，终端里不提交任何东西。
  // 先核对还是打开时那个 Agent、屏幕上是输入框（开着菜单或对话框时 Shift+Tab 会起别的作用），再按键；切换途中多按的次数攒着，下一轮一起按。
  cycleMode(cx) {
    this.modePending = (this.modePending ?? 0) + 1;
    if (this.modeBusy) return;
    this.modeBusy = true;
    cx.notify();
    const address = this.target.address;
    cx.spawn(async (cx) => {
      let dead = false;
      const live = () => {
        if (this.closed || dead) return false;
        try { cx.notify(); return true; } catch { dead = true; return false; }
      };
      try {
        while (this.modePending > 0) {
          if (inflight.has(address)) throw new Error("正在发送，发完再切换模式。");
          const c = await this.check();
          if (!live()) return;
          // hc keys 会先等终端安静再按：Agent 工作中，这段时间里可能弹出确认框，Shift+Tab 就按进框里了
          if (c.state !== "idle" && c.state !== "done") throw new Error(`${this.target.name} 现在是 ${c.state} 状态，这时按键可能落进它随时弹出的确认框，没有切换模式。等它停下再切，或直接在终端里按 Shift+Tab。`);
          const box = await this.readBox();
          if (!live()) return;
          // 只在看得到模式行的平常输入框里按：shell 模式、菜单、对话框、补全列表里 Shift+Tab 的作用不一定是切模式
          if (!box || box.shell || !this.agentMode) throw new Error("终端里现在不是平常的输入框（可能开着菜单、对话框，或在 shell 模式），没有切换模式。");
          if (inflight.has(address)) throw new Error("正在发送，发完再切换模式。");
          const keys = Array(this.modePending).fill("shift+tab");
          this.modePending = 0;
          this.agentMode = null;   // 按没按成功说不准，等读屏再显示
          const r = await hc(["keys", "--json", "--", address, ...keys]);
          if (!live()) return;
          if (r.code !== 0) throw new Error(`切换模式失败：${hcError(r)?.message ?? r.stderr.trim()}`);
          await cx.sleep(150);   // 等屏幕刷新
          await this.readBox().catch(() => {});
        }
      } catch (e) {
        this.modePending = 0;
        if (live()) this.msg = { level: "error", text: String(e.message ?? e).replace("没有发送", "没有切换模式") };
      } finally {
        if (live()) this.modeBusy = false;
      }
    });
  }

  // Tab：选中光标后面的下一个 {{…}}，到头绕回。只有正文里有占位符时才会收到（见 bindKeys）
  jump() {
    const v = this.ed.value();
    if (v !== this.synced) return;   // 输入法组词中
    const f = nextField(v, this.ed.selected_range());
    if (f) this.ed.set_selected_range(f);
  }

  templates() {
    return cache.get(SETTINGS)?.templates ?? [];
  }

  tplRows() {
    const q = (this.tplQuery ?? "").trim().toLowerCase();
    return this.templates().filter((t) => !q || t.name.toLowerCase().includes(q) || t.text.toLowerCase().includes(q));
  }

  // 模板面板：打开时键盘放到搜索框，打字过滤，↑↓ 选，Enter 插入；再按一次 ⌘T 或 Esc 收起，键盘回到编辑器
  toggleTemplates(cx) {
    this.showTemplates = !this.showTemplates;
    this.tplArmed = null;
    if (this.showTemplates) {
      if (!this.tplSearch) {
        this.tplSearch = InputState.new({ placeholder: "搜索模板（↑↓ 选择，Enter 插入）" });
        this.tplSearch.on("change", (_e, cx) => { this.tplQuery = this.tplSearch.value(); this.tplIndex = 0; cx.notify(); });
        this.tplSearch.on("submit", (_e, cx) => { const t = this.tplRows()[this.tplIndex ?? 0]; if (t) this.insertTemplate(t, cx); });
        this.tplName = InputState.new({ placeholder: "模板名称（留空就用第一行）" });
        this.tplName.on("submit", (_e, cx) => this.saveTemplate(cx));
      }
      this.tplIndex = 0;
      this.tplSearch.focus?.();
    } else this.ed.focus?.();
    cx.notify();
  }

  // 编辑器是空的就整段换成模板，否则插在光标处；然后选中插进来的第一个 {{…}}，直接打字就替换掉
  insertTemplate(tpl, cx) {
    const ed = this.ed;
    this.showTemplates = false;
    if (!ed.replace || !ed.set_selected_range) {
      // 0.1.11 没有选区接口：追加到末尾
      const cur = ed.value().replace(/\s+$/, "");
      this.setText(cur ? `${cur}\n\n${tpl.text}` : tpl.text);
    } else {
      if (!ed.value().trim()) ed.set_selected_range({ start: 0, end: ed.value().length });
      const at = ed.selected_range().start;
      ed.replace(tpl.text);
      const f = fields(tpl.text)[0] ?? { start: tpl.text.length, end: tpl.text.length };
      ed.set_selected_range({ start: at + f.start, end: at + f.end });
    }
    ed.focus?.();
    cx.notify();
  }

  // 把编辑器里的内容存成模板；填了已有的名字就覆盖（改模板 = 插入 → 修改 → 同名再存）
  saveTemplate(cx) {
    const text = clean(this.ed.value());
    if (!text.trim()) return this.say("error", "编辑器是空的，没有内容可以存成模板。", cx);
    const typed = this.tplName.value().trim(), list = this.templates();
    let name = [...(typed || text.trim().split("\n")[0].trim())].slice(0, 30).join("");
    // 只有明确填了名字才覆盖同名模板；用第一行推出来的名字撞了就加序号
    if (!typed) for (let i = 2, base = name; list.some((t) => t.name === name); i++) name = `${base} (${i})`;
    const old = typed && list.find((t) => t.name === name);
    if (old) Object.assign(old, { text, time: Date.now() });
    else list.unshift({ id: newId(), name, text, time: Date.now() });
    this.tplName.set_value("");
    save(SETTINGS).catch((e) => { this.msg = { level: "error", text: `模板没存上：${e.message ?? e}` }; });
    this.say("ok", `${old ? "已更新" : "已存为"}模板「${name}」。`, cx);
  }

  deleteTemplate(id, cx) {
    if (this.tplArmed !== id) { this.tplArmed = id; return cx.notify(); }
    this.tplArmed = null;
    const s = cache.get(SETTINGS);
    s.templates = s.templates.filter((t) => t.id !== id);
    save(SETTINGS).catch((e) => { this.msg = { level: "error", text: `模板没删掉：${e.message ?? e}` }; });
    cx.notify();
  }

  // ⌘⇧E 时焦点正在某个 Composer 上：当作「关掉它」。
  toggleComposer() {
    const f = focused();
    const pane = f?.pane && panes().find((x) => x.pane === f.pane && x.mod === "prompt-editor");
    if (!pane) return false;
    run("pane.close", { pane: pane.pane });
    closeOverlay(props().overlay);
    return true;
  }

  // 在目标 Agent 的 pane 下方开 Composer，然后关掉浮窗。
  openComposer() {
    const at = panes().find((x) => x.terminal === this.target.address);
    if (!at) return false;
    this.closed = true;   // 这个浮窗还没建编辑器就要关了，close() 不用再存任何东西
    sessionStorage.removeItem("target");
    // 这个 Agent 自己的 Composer 已经在 init 里聚焦过了，到这里还有的是别的 Agent 的：一个 tab 只放一个，换成当前的
    const other = composerIn(at.tab);
    if (other) run("pane.close", { pane: other.pane });
    run("pane.split", { direction: "down", pane: at.pane, mod: "prompt-editor", props: { mode: "composer", target: this.target, tab: at.tab } });
    closeOverlay(props().overlay);
    return true;
  }

  switchMode(cx) {
    if (this.sending) return this.say("warn", "发送中，等结果出来再切换。", cx);
    const d = this.data();
    d.draft = this.ed.value();
    d.sel = this.ed.selected_range?.() ?? null;
    save(this.target.address).catch(() => {});
    this.setting("mode", this.composer ? "window" : "composer");
    if (this.composer) {
      openOverlay({ mod: "prompt-editor", kind: "window", key: "prompt-editor", frame: "none", props: { target: this.target, fromSwitch: true } });
      const own = composerIn(props().tab);
      if (own) run("pane.close", { pane: own.pane });
      return;
    }
    const at = panes().find((x) => x.terminal === this.target.address);
    if (!at) return this.say("error", "找不到这个 Agent 所在的 pane，没法停靠到它下方。", cx);
    const old = composerIn(at.tab);
    if (old) run("pane.close", { pane: old.pane });
    run("pane.split", { direction: "down", pane: at.pane, mod: "prompt-editor", props: { mode: "composer", target: this.target, tab: at.tab, fromSwitch: true } });
    closeOverlay(props().overlay);
  }

  setting(key, value) {
    cache.get(SETTINGS)[key] = value;
    save(SETTINGS).catch(() => {});
  }

  dismiss() {
    if (!this.composer) return closeOverlay(props().overlay);
    const own = composerIn(props().tab);
    if (own) run("pane.close", { pane: own.pane });
  }

  // 打开时聚焦的终端（terminal.show 临时换上的那个优先），必须是报告状态的 Agent。
  pick() {
    const f = focused();
    const address = f?.shown ?? f?.terminal;
    const a = agents().find((x) => x.address === address);
    if (!a) return null;
    const fp = fingerprint(terminals().find((x) => x.address === address));
    return { address, app: a.app, name: a.program?.name ?? a.app ?? "Agent", where: `${a.space_name} / ${a.tab_name}`, fp: { ...fp, app: fp.app ?? a.app } };
  }

  data() { return this.target && cache.get(this.target.address); }

  async saveDraft() {
    if (this.closed) return;
    const d = await loadData(this.target.address);
    if (this.closed) return;
    d.draft = this.ed.value();
    d.sel = this.ed.selected_range?.() ?? null;
    await save(this.target.address).catch((e) => { this.msg = { level: "error", text: `草稿没存上：${e.message ?? e}` }; });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.saveTask?.cancel();
    this.focusTask?.cancel();
    this.unstickTask?.cancel();
    if (this.composer && composerTarget.get(props()?.tab) === this.target?.address) composerTarget.delete(props().tab);
    sessionStorage.removeItem("target");
    sessionStorage.removeItem("seen");
    if (!this.ed) return;
    const address = this.target.address, text = this.ed.value(), sel = this.ed.selected_range?.() ?? null;
    this.ed.release();
    const d = await loadData(address);
    d.draft = text;
    if (sel) d.sel = sel;
    // 本窗口发出去的还没回来，之后的结果没人接。还在校验的不会再往下走（send 里每步都看 closed），肯定没发；已经在发的按「待确认」处理。
    if (this.sending && inflight.has(address)) {
      inflight.delete(address);
      if (d.attempt.status === "validating") Object.assign(d.attempt, { status: "failed", lastError: "校验途中关闭了编辑器，没有发送", updatedAt: Date.now() });
      else Object.assign(d.attempt, { status: "unknown", lastError: "发送途中关闭了编辑器", updatedAt: Date.now() });
      record(d, d.attempt);
    }
    await save(address).catch(() => {});
  }

  say(level, text, cx) {
    this.msg = { level, text };
    cx?.notify();
  }

  // set_value 不发 change 事件，synced 要自己跟上。
  setText(text, persist = true) {
    this.synced = text;
    this.ed.set_value(text);
    this.ed.set_selected_range?.({ start: text.length, end: text.length });
    if (persist) this.saveDraft();
  }

  // 整段换成 text；有 replace 时走编辑器自己的撤销栈，⌘Z 能撤回
  replaceAll(text) {
    if (this.ed.replace && this.ed.set_selected_range) {
      this.ed.set_selected_range({ start: 0, end: this.ed.value().length });
      this.ed.replace(text);
    } else this.setText(text);
  }

  onSend(cx) {
    if (!this.ed || this.closed) return;
    const v = this.ed.value(), address = this.target.address;
    if (v !== this.synced) return this.say("warn", "输入法还在组词：先选字上屏，再发送。", cx);
    if (inflight.has(address)) return this.say("info", "正在发送，请稍候。", cx);
    const prompt = clean(v);
    if (!prompt.trim()) return this.say("error", "草稿是空的。", cx);
    // 实测 Claude Code 收到以 ! 开头的粘贴会进 shell 模式，回车后直接当命令执行
    if (prompt.startsWith("!")) return this.say("error", "Prompt 以 ! 开头，会被 Agent 当成 shell 命令直接执行，没有发送。去掉开头的 !，或在前面加一个空格再发。", cx);
    // 模板里的 {{…}} 还没填完：先提醒一次，紧接着再按一次才原样发送
    const n = fields(prompt).length;
    if (n && this.fieldsArmed !== prompt) {
      this.fieldsArmed = prompt;
      return this.say("warn", `还有 ${n} 处 {{…}} 没填，按 Tab 跳过去；确实要原样发送，再按一次 ${win()?.platform === "macos" ? "⌘↩" : "Ctrl+Enter"}。`, cx);
    }
    this.fieldsArmed = null;
    this.send(prompt, cx);
  }

  // 只由按钮显式触发：把待确认的那条原样再发一次，沿用同一个 id。
  resend(cx) {
    const a = this.data()?.attempt;
    if (a?.status !== "unknown" || inflight.has(this.target.address)) return;
    const wait = (a.updatedAt ?? 0) + HOLD_MS - Date.now();
    if (wait > 0) return this.say("warn", `原来那次可能还在 core 里排队（终端里有没发完的输入时最多等 60 秒），约 ${Math.ceil(wait / 1000)} 秒后再看终端判断要不要重发。`, cx);
    const fp = this.target.fp ?? {};
    if (["created", "pid"].some((k) => a.fp?.[k] != null && fp[k] != null && a.fp[k] !== fp[k])) {
      return this.say("warn", "这一条是发给这个终端里之前那个会话的，不能原样重发给现在的会话。要发给现在的，点「恢复到编辑器」后再发送。", cx);
    }
    this.send(a.prompt, cx, a.id);
  }

  resolve(status, cx) {
    const a = this.data()?.attempt;
    if (a?.status !== "unknown") return;
    Object.assign(a, { status, updatedAt: Date.now() });
    const d = this.data();
    if (d.history.some((h) => h.id === a.id)) record(d, a);
    save(this.target.address).catch(() => {});
    this.msg = null;
    cx.notify();
  }

  restore(cx) {
    const a = this.data()?.attempt;
    if (!a) return;
    this.replaceAll(a.prompt);
    cx.notify();
  }

  relock(cx) {
    const t = terminals().find((x) => x.address === this.target.address);
    if (!t) return this.say("error", "这个终端已经不在了，没法重新锁定。", cx);
    const fp = fingerprint(t);
    this.target = { ...this.target, fp: { ...fp, app: fp.app ?? this.target.app }, app: fp.app ?? this.target.app };
    sessionStorage.setItem("target", JSON.stringify(this.target));
    const a = this.data()?.attempt;
    if (a?.reason === "identity") a.reason = null;
    this.say("ok", "已重新锁定到这个终端里现在的 Agent，可以发送了。", cx);
  }

  send(prompt, cx, id = newId()) {
    if (this.modeBusy) return this.say("warn", "正在切换模式，切完再发。", cx);
    const address = this.target.address;
    inflight.add(address);
    this.sending = id;
    this.say("info", "发送中…", cx);
    cx.spawn(async (cx) => {
      let a = null, typed = false, dead = false;
      const set = (status, extra) => Object.assign(a, { status, updatedAt: Date.now(), ...extra });
      // 热更新不调用 close()，旧版本的任务要到下一次用 cx 才会停。每次 await 回来先碰一下 cx：旧任务停在这里，不发送也不写盘。
      const live = () => {
        if (this.closed || dead) return false;
        try { cx.notify(); return true; } catch { dead = true; return false; }
      };
      try {
        const d = await loadData(address);
        if (!live()) return;
        if (d.attempt && PENDING.has(d.attempt.status) && d.attempt.id !== id) {
          inflight.delete(address);
          this.sending = null;
          return this.say("warn", "上一条的发送结果待确认：先在上面确认它有没有送达。", cx);
        }
        const now = Date.now();
        a = d.attempt = { id, address, app: this.target.app, fp: { ...this.target.fp }, prompt, createdAt: now, updatedAt: now, status: "validating", beforeTurn: null, lastError: null, started: null };
        await save(address).catch((e) => { throw definite(`发送记录写不进磁盘，没有发送：${e.message ?? e}`); });
        if (!live()) return;
        let check = await this.check();
        if (!live()) return;
        // 图片先传到 Agent 那台机器（不打任何字），标记换成落地路径；传不过去就不发
        const imgs = d.images ?? {}, landed = {};
        for (const [, n] of prompt.matchAll(IMG)) {
          if (!imgs[n] || landed[n]) continue;
          const fail = (why) => definite(`第 ${n} 张图片传不过去：${why}，没有发送。草稿和图片都保留着。`);
          const r = await hc(["put", "--json", "--", address, imgs[n]]).catch((e) => { throw fail(e.message ?? e); });
          if (!live()) return;
          if (r.code !== 0) throw fail(hcError(r)?.message ?? r.stderr.trim());
          const p = JSON.parse(r.stdout).path;
          landed[n] = /\s/.test(p) ? `"${p}"` : p;
        }
        const text = prompt.replace(IMG, (m, n) => landed[n] ?? m);
        // 选中的是对话框里可打字的那一项：清的是这一项，不是平常的输入框
        const dialog = Boolean(check.option);
        const cleared = dialog ? await this.clearOption(check.option, live, cx) : this.scr ? await this.clearBox(live, cx) : false;
        if (!live()) return;
        // 传图、清空都可能花几秒（Agent 在输出时 hc keys 要等安静），对话框里的选项用户随时可能换掉：发之前再核对一次，--if 用新状态
        if (cleared || Object.keys(landed).length || dialog) {
          a.cleared = cleared === "cleared";
          check = await this.check();
          if (!live()) return;
          if (Boolean(check.option) !== dialog) throw definite("终端里的对话框刚刚出现或关掉了，没有发送。草稿已保留。");
          if (dialog && !check.option.empty) throw definite("对话框里那一项没能清空，没有发送。草稿已保留。");
        }
        // 到这里才记下实际要发的文本：之前失败的话，记录里还是带 [图片 #N] 的原文，「恢复到编辑器」能拿回标记
        set("sending", { beforeTurn: check.turn, prompt: text });
        await save(address).catch((e) => { throw definite(`发送记录写不进磁盘，没有发送：${e.message ?? e}`); });
        if (!live()) return;
        const args = ["send", "--json"];
        // idle/working 时让 core 在打字那一刻再核对一次状态；done/error 没有对应的原子条件。
        if (check.state === "idle" || check.state === "working") args.push("--if", check.state);
        // core 默认不往 blocked 的程序里打字（会答掉它的对话框）；这里要的正是把文字打进选中的那一项
        if (dialog) args.push("--force");
        let r;
        typed = true;
        try { r = await hc([...args, "--", address, text]); }
        catch (e) { if (live()) set("unknown", { lastError: String(e.message ?? e) }); return; }
        if (!live()) return;
        if (r.code === 0) {
          let res;
          try { res = JSON.parse(r.stdout); } catch { return set("unknown", { lastError: "hc 的返回无法解析" }); }
          set(res.started === true ? "started" : "submitted", { started: res.started ?? null });
          // 只在编辑器里还是刚发出去的那段时清空；发送途中改过就不动
          if (clean(this.ed.value()) === prompt) {
            // 图片的本地副本已经传过去了，删掉（包括正文里标记被删掉、没发的那些）
            const paths = Object.values(d.images ?? {}).filter((p) => p.startsWith(`${imgDir()}/`));
            d.images = {};
            if (paths.length) exec("rm", ["-f", "--", ...paths]).catch(() => {});
            this.setText("");
          }
        } else {
          const e = hcError(r);
          if (e && NOT_TYPED.has(e.kind)) set("failed", { lastError: `${e.message}${e.hint ? `（${e.hint}）` : ""}` });
          else set("unknown", { lastError: e?.message ?? (r.stderr.trim() || `hc 退出码 ${r.code}`) });
        }
      } catch (e) {
        if (!live() || !a) return;
        if (e.definite || !typed) set("failed", { lastError: e.message ?? String(e), reason: e.reason ?? null });
        else set("unknown", { lastError: String(e.message ?? e) });
      } finally {
        if (live() && this.sending === id) {
          inflight.delete(address);
          this.sending = null;
          this.msg = null;
          if (a?.status === "started" || a?.status === "submitted") this.imported = null;
          if (a) {
            const s = await loadData(SETTINGS);
            record(cache.get(address), a);
            if (s.history === null && RECORDED.has(a.status)) this.consent = true;
            await save(address).catch((e) => { this.msg = { level: "error", text: `发送记录没存上：${e.message ?? e}` }; });
          }
          cx.notify();
        }
      }
    });
  }

  // 发之前问 core：终端还活着、还是打开时那个 Agent（同一个进程）、没在等人确认。
  async check() {
    const { address, app, fp, name } = this.target;
    const r = await hc(["get", "--json", "--", address]).catch((e) => { throw definite(`无法确认目标终端：${e.message ?? e}。没有发送。`); });
    if (r.code !== 0) {
      const e = hcError(r);
      throw definite(e?.kind === "not_found" ? `终端 ${address} 已经不存在，没有发送。` : `无法确认目标终端：${e?.message ?? r.stderr.trim()}。没有发送。`);
    }
    const t = JSON.parse(r.stdout);
    if (t.state !== "live") throw definite(`终端 ${address} 已退出，没有发送。`);
    if (!t.status) throw definite(`${address} 里已经没有在报告状态的 Agent（可能退回了 shell），为免把 Prompt 当命令执行，没有发送。`);
    const now = fingerprint(t);
    if ((now.app ?? null) !== (app ?? null)) throw definite(`${address} 里的 Agent 变了：打开时是 ${app}，现在是 ${now.app ?? "未知"}，没有发送。`);
    if (["created", "pid"].some((k) => fp?.[k] != null && now[k] != null && fp[k] !== now[k])) {
      throw definite(`${address} 里的 ${name} 重启过（进程变了），为免发给另一个会话，没有发送。确认没问题就点「重新锁定」。`, "identity");
    }
    if (t.status.state === "blocked") {
      // Claude Code 的 plan 审批框、提问框：终端里选中了可以打字的那一项，就把 Prompt 打进这一项；别的对话框照旧不发。
      // Codex 的审批框和提问框实测都没有可以打字的项（选中「No, and tell Codex what to do differently」回车只是关掉框，--force 会直接答掉整个问题），照旧不发
      const dialog = Boolean(this.scr?.dialog?.(t.status));
      const option = dialog ? this.scr.option(await this.readScreen()) : null;
      if (option) return { state: t.status.state, turn: t.turn ?? null, option };
      throw definite(dialog ? `${name} 在等你回答终端里的对话框：先在终端里用 ↑↓ 选到「Tell Claude what to change」或「Type something.」那一项，再发送。草稿已保留。`
        : `${name} 正在等你处理（${t.status.msg ?? t.status.kind ?? "权限或提问"}），先在终端里处理完再发。`);
    }
    return { state: t.status.state, turn: t.turn ?? null };
  }

  setHistory(on, cx) {
    const s = cache.get(SETTINGS);
    s.history = on;
    this.consent = false;
    const d = this.data(), a = d?.attempt;
    if (on && a) record(d, a);
    save(SETTINGS).catch(() => {});
    if (on && a) save(this.target.address).catch(() => {});
    cx.notify();
  }

  toggleHistory(cx) {
    this.showHistory = !this.showHistory;
    this.clearArmed = false;
    if (this.showHistory && !this.search) {
      this.search = InputState.new({ placeholder: "搜索历史" });
      this.search.on("change", (_e, cx) => { this.query = this.search.value(); cx.notify(); });
      this.search.on("focus", () => { this.searchFocused = true; });
      this.search.on("blur", () => { this.searchFocused = false; });
    }
    cx.notify();
  }

  deleteEntry(id, cx) {
    const d = this.data();
    d.history = d.history.filter((h) => h.id !== id);
    save(this.target.address).catch(() => {});
    cx.notify();
  }

  // 清空所有 Agent 的历史（草稿和发送记录不动）；要点两次
  clearAll(cx) {
    if (!this.clearArmed) { this.clearArmed = true; return cx.notify(); }
    this.clearArmed = false;
    cx.spawn(async (cx) => {
      const list = async () => {
        try { return await fs.readdir(dir()); }
        catch {
          // app 目录不在 home 下（自定义 HERDR_APP_HOME）时 fs.readdir 会被拒（同步抛错），退回用 ls 列
          const r = await exec("ls", ["-1", dir()]);
          if (r.code !== 0) throw new Error(r.stderr.trim());
          return r.stdout.split("\n").filter(Boolean);
        }
      };
      const names = await list().catch(() => null);
      if (!names) return this.closed || this.say("error", `没能列出 ${dir()}，历史没有清空；可以手动删掉里面除 _settings.json 以外的文件。`, cx);
      let cleared = 0, failed = 0;
      for (const name of names) {
        if (!name.endsWith(".json") || name === `${SETTINGS}.json`) continue;
        try {
          const key = decodeURIComponent(name.slice(0, -5));
          const d = await loadData(key);
          if (!d.history?.length) continue;
          d.history = [];
          await save(key);
          cleared++;
        } catch { failed++; }
      }
      if (this.closed) return;
      this.say(failed ? "warn" : "ok", `已清空 ${cleared} 个 Agent 的历史${failed ? `，${failed} 个文件没处理成功，在 ${dir()} 里` : ""}。`, cx);
    });
  }

  historyPanel(t, button) {
    const s = cache.get(SETTINGS), d = this.data();
    const q = (this.query ?? "").trim().toLowerCase();
    const rows = (d?.history ?? []).filter((h) => !q || h.text.toLowerCase().includes(q));
    const label = { started: "已送达", submitted: "未确认", unknown: "待确认", confirmed: "已确认", dropped: "已放弃" };
    const panel = v_flex().id("pe-hpanel").flex_none().mx(8).mt(8).p(8).gap(6).rounded(6).border_1().border_color(t.border).bg(t.raised).text_size(12);
    if (s?.history !== true) return panel
      .child(div().text_color(t.muted).child("历史没有开启。开启后已发送的 Prompt 会存在本机 data/prompt-editor 里（每个 Agent 最多 50 条），内容可能含密钥、代码等敏感信息。不论开不开，最近一次发送的原文都会留在发送记录里，用来恢复和核实。"))
      // 关掉历史只是不再追加；以前存的照样可以清掉
      .child(h_flex().gap(6)
        .child(button("pe-h-on", "开启历史", (_e, cx) => this.setHistory(true, cx)))
        .child(button("pe-h-clear", this.clearArmed ? "再点一次：清空所有 Agent 的历史" : "清空以前的历史", (_e, cx) => this.clearAll(cx))));
    return panel
      .child(Input.new(this.search).w_full().px(6).py(3).rounded(4).border_1().border_color(t.border).bg(t.popover))
      .child(v_flex().id("pe-hlist").max_h(150).gap(4).overflow_y_scrollbar()
        .children(rows.length ? rows.map((h) => h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground)
            .child(`${when(h.time)} · ${label[h.status] ?? h.status} · ${h.text.split("\n")[0]}`))
          .child(button(`pe-h-load-${h.id}`, "载入", (_e, cx) => { this.replaceAll(h.text); cx.notify(); }))
          .child(button(`pe-h-copy-${h.id}`, "复制", (_e, cx) => cx.write_to_clipboard(h.text)))
          .child(button(`pe-h-del-${h.id}`, "删除", (_e, cx) => this.deleteEntry(h.id, cx))))
          : [div().text_color(t.dim).child(q ? "没有匹配的历史。" : "还没有历史。")]))
      .child(h_flex().gap(6)
        .child(button("pe-h-off", "关闭历史", (_e, cx) => this.setHistory(false, cx)))
        .child(button("pe-h-clear", this.clearArmed ? "再点一次：清空所有 Agent 的历史" : "清空全部", (_e, cx) => this.clearAll(cx))));
  }

  // 右下角拖动缩放。拖动期间根节点铺开一块透明区域接住指针。
  resizeTo(e, cx) {
    const d = this.drag, clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));
    this.size = { w: clamp(d.w + e.position.x - d.x, MIN_W, MAX_W), h: clamp(d.h + e.position.y - d.y, MIN_H, MAX_H) };
    cx.notify();
  }

  endDrag(cx) {
    if (!this.drag) return;
    this.drag = null;
    this.setting("size", this.size);
    cx.notify();
  }

  onEscape(cx) {
    if (this.showTemplates) return this.toggleTemplates(cx);
    if (this.sending && !this.escArmed) {
      this.escArmed = true;
      return this.say("warn", "正在发送：现在关闭，这条会记为「待确认」，之后要你核实。再按一次 Esc 关闭。", cx);
    }
    this.dismiss();
  }

  attemptCard(t, button) {
    const a = this.data()?.attempt;
    if (!a || a.status === "confirmed" || a.status === "dropped") return null;
    const name = this.target.name, first = a.prompt.split("\n")[0].slice(0, 60);
    const clearedNote = a.cleared ? "终端输入框里原来的内容已清掉。" : "";
    const line = {
      validating: [t.muted, "发送中…"],
      sending: [t.muted, "发送中…"],
      started: [t.done, `已送达 ${a.address}，${name} 已开始处理。${clearedNote}`],
      submitted: [t.blocked, `已粘贴并回车，但没看到 ${name} 开始处理（可能在排队），未确认送达。${clearedNote}`],
      failed: [t.ansi1, `没有发送：${a.lastError}${clearedNote}`],
      unknown: [t.blocked, `待确认：${a.lastError}。可能已经送达，先看一眼终端。`],
    }[a.status];
    if (!line) return null;
    const card = v_flex().id("pe-attempt").flex_none().mx(8).mt(8).p(8).gap(6).rounded(6).border_1().border_color(t.border).bg(t.raised).text_size(12)
      .child(div().text_color(line[0]).child(line[1]))
      .child(div().text_color(t.dim).truncate().child(`「${first}」`));
    const actions = h_flex().gap(6);
    if (a.status === "unknown") actions
      .child(button("pe-ok", "已收到", (_e, cx) => this.resolve("confirmed", cx)))
      .child(button("pe-resend", "没收到，重发", (_e, cx) => this.resend(cx)))
      .child(button("pe-drop", "不发了", (_e, cx) => this.resolve("dropped", cx)))
      .child(button("pe-show", "查看终端", () => run("agent.focus", { terminal: a.address })));
    if (a.status === "submitted" || a.status === "unknown" || a.status === "failed") actions.child(button("pe-restore", "恢复到编辑器", (_e, cx) => this.restore(cx)));
    if (a.status === "failed" && a.reason === "identity") actions.child(button("pe-relock", "重新锁定", (_e, cx) => this.relock(cx)));
    return card.child(actions);
  }

  templatePanel(t, button) {
    const rows = this.tplRows();
    const pick = Math.min(this.tplIndex ?? 0, Math.max(0, rows.length - 1));
    return v_flex().id("pe-tpanel").flex_none().mx(8).mt(8).p(8).gap(6).rounded(6).border_1().border_color(t.border).bg(t.raised).text_size(12)
      // 只有键盘在面板里（搜索框、名称框）时才收到
      .on_key_down((e, cx) => {
        if (e.keystroke !== "up" && e.keystroke !== "down") return;
        cx.stop_propagation();
        this.tplIndex = Math.max(0, Math.min(rows.length - 1, pick + (e.keystroke === "down" ? 1 : -1)));
        cx.notify();
      })
      .child(Input.new(this.tplSearch).w_full().px(6).py(3).rounded(4).border_1().border_color(t.border).bg(t.popover))
      .child(v_flex().id("pe-tlist").max_h(150).gap(4).overflow_y_scrollbar()
        .children(rows.length ? rows.map((tpl, i) => h_flex().gap(6).items_center().px(4).rounded(4).when(i === pick, (el) => el.bg(t.hover))
          .child(div().flex_none().text_color(t.foreground).child(tpl.name))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(tpl.text.split("\n")[0]))
          .child(button(`pe-t-insert-${tpl.id}`, "插入", (_e, cx) => this.insertTemplate(tpl, cx)))
          .child(button(`pe-t-del-${tpl.id}`, this.tplArmed === tpl.id ? "再点一次删除" : "删除", (_e, cx) => this.deleteTemplate(tpl.id, cx))))
          : [div().text_color(t.dim).child(this.templates().length ? "没有匹配的模板。" : "还没有模板。在编辑器里写好内容，用 {{提示}} 标出要填的地方，再点「把当前内容存为模板」。插入后按 Tab 依次跳到每个 {{…}}。")]))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).child(Input.new(this.tplName).w_full().px(6).py(3).rounded(4).border_1().border_color(t.border).bg(t.popover)))
        .child(button("pe-t-save", "把当前内容存为模板", (_e, cx) => this.saveTemplate(cx))));
  }

  importCard(t, button) {
    const m = this.imported;
    if (!m) return null;
    const lost = m.collapsed ? "其中折叠的粘贴内容取不出来，发送时会一起被清掉。" : "";
    const line = {
      info: "终端输入框里有折叠的粘贴，内容取不出来；发送时会一起被清掉。",
      auto: `已从终端输入框导入 ${[...m.text ?? ""].length} 字，发送时会清掉终端里那段。${lost}`,
      choose: `终端输入框里还有一段没发出去的（发送时会被清掉）：${lost}`,
      ask: `终端输入框里有一段文字，可能是 Claude 的建议，也可能是你打了一半的（发送时都会被替换掉）：${lost}`,
    }[m.mode];
    const card = v_flex().id("pe-import").flex_none().mx(8).mt(8).p(8).gap(6).rounded(6).border_1().border_color(t.border).bg(t.raised).text_size(12)
      .child(div().text_color(t.foreground).child(line))
      .when(m.mode === "choose" || m.mode === "ask", (el) => el.child(div().text_color(t.dim).truncate().child(`「${m.text.split("\n")[0].slice(0, 60)}」`)));
    const actions = h_flex().gap(6);
    if (m.mode === "auto" && this.ed.value() === m.text) actions.child(button("pe-import-undo", "撤销导入", (_e, cx) => this.takeImport("undo", cx)));
    if (m.mode === "choose") actions
      .child(button("pe-import-append", "追加到草稿末尾", (_e, cx) => this.takeImport("append", cx)))
      .child(button("pe-import-replace", "替换草稿", (_e, cx) => this.takeImport("replace", cx)));
    if (m.mode === "ask") actions.child(button("pe-import-replace", "导入", (_e, cx) => this.takeImport(this.ed.value().trim() ? "append" : "replace", cx)));
    actions.child(button("pe-import-dismiss", m.mode === "choose" || m.mode === "ask" ? "不要" : "知道了", (_e, cx) => this.takeImport("dismiss", cx)));
    return card.child(actions);
  }

  render(cx) {
    // Composer 的 pane 是焦点 pane，但键盘不在编辑器也不在历史搜索框（切 space / tab 回来时就是这样）：交回编辑器。
    // 历史或模板面板开着时不抢：键盘可能在它们的输入框里（0.1.16 上 focus 事件不触发，edFocused / searchFocused 靠不住）
    if (this.composer && this.ed && !this.closed && !this.edFocused && !this.searchFocused && !this.showHistory && !this.showTemplates && composerIn(props().tab)?.focused) this.ed.focus?.();
    const t = theme();
    const stop = (_e, cx) => cx.stop_propagation();
    const mac = win()?.platform === "macos";
    const live = this.target && agents().find((a) => a.address === this.target.address);
    const color = { ok: t.done, warn: t.blocked, error: t.ansi1, info: t.muted };
    // 有 {{…}} 时 Tab 跳占位符，目标 Agent 认识模式时 Shift+Tab 切模式；不满足时这两个键还是编辑器自己的（见 bindKeys）
    const hasFields = Boolean(this.ed?.set_selected_range) && fields(this.ed.value()).length > 0;
    const canMode = Boolean(this.scr?.mode);
    // 正文里出现过的图片标记，各显示一张缩略图（image() 的路径相对 Herdr 的 app 目录）
    const imgs = this.data()?.images ?? {};
    const pics = this.ed ? [...new Set([...this.ed.value().matchAll(IMG)].map((m) => m[1]))].filter((n) => imgs[n]).map((n) => [n, imgs[n]]) : [];
    const button = (id, label, onClick) => div().id(id).flex_none().px(8).py(2).rounded(4).text_size(12).border_1().border_color(t.border).bg(t.popover)
      .text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover)).on_mouse_down("left", stop).on_click(onClick).child(label);

    const header = h_flex().h(34).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).cursor_grab()
      .child(div().size(8).rounded(4).bg(live ? t[live.status] ?? t.unknown : t.unknown))
      .child(div().id("pe-target").flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).cursor_pointer()
        .on_mouse_down("left", stop).on_click(() => this.target && run("agent.focus", { terminal: this.target.address }))
        .child(this.target ? `${this.target.name} · ${this.target.address} · ${this.target.where}` : "Prompt"))
      .when(Boolean(this.target), (el) => el.child(div().text_size(12).text_color(t.muted)
        .child(`${live ? live.status : "已不在 Agent 列表"}${this.modeBusy ? " · 切换中…" : this.agentMode ? ` · ${this.agentMode}` : ""}`)))
      .when(Boolean(this.ed), (el) => el
        .child(button("pe-add-image", "添加图片", (_e, cx) => this.pickImages(cx)))
        .child(button("pe-templates", this.showTemplates ? "收起模板" : "模板", (_e, cx) => this.toggleTemplates(cx)))
        .child(button("pe-history", this.showHistory ? "收起历史" : "历史", (_e, cx) => this.toggleHistory(cx)))
        .child(button("pe-mode", this.composer ? "改为浮窗" : "停靠到底部", (_e, cx) => this.switchMode(cx))))
      .child(div().id("pe-close").px(6).rounded(4).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop).on_click(() => this.dismiss()).child("✕"));

    const footer = v_flex().flex_none().px(12).py(7).gap(4).border_t(1).border_color(t.border).text_size(12)
      .on_mouse_down("left", stop)
      .when(Boolean(this.msg), (el) => el.child(div().text_color(color[this.msg.level]).child(this.msg.text)))
      .when(Boolean(this.target && !this.scr), (el) => el.child(div().text_color(t.dim)
        .child("这个 Agent 不支持读取终端输入框：发送前请确认终端里没有没发完的字，否则会被一起提交。")))
      .child(h_flex().gap(10).items_center()
        .child(div().flex_1().text_color(t.dim).child(["Enter 换行", `${mac ? "⌘↩" : "Ctrl+Enter"} 发送`, hasFields && "Tab 下一个 {{…}}",
          canMode && `${mac ? "⇧Tab" : "Shift+Tab"} 切换模式`, `${mac ? "⌘T" : "Ctrl+T"} 模板`, "Esc 关闭（保留草稿）"].filter(Boolean).join(" · ")))
        .when(Boolean(this.ed), (el) => el.child(div().flex_none().text_color(t.dim).child(`${[...(this.ed?.value() ?? "")].length} 字`)))
        .when(!this.composer, (el) => el.child(div().id("pe-grip").flex_none().size(14).text_color(t.dim).cursor_nwse_resize()
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            if (e.click_count === 2) { this.size = { ...DEFAULT_SIZE }; this.setting("size", this.size); return cx.notify(); }
            this.drag = { x: e.position.x, y: e.position.y, w: this.size.w, h: this.size.h };
            cx.notify();
          }).child("◢"))));

    const card = this.ed && this.attemptCard(t, button);
    const importCard = this.ed && this.importCard(t, button);
    const panel = (this.composer ? v_flex().id("pe-panel").size_full().bg(t.background)
      : v_flex().id("pe-panel").w(this.size.w).h(this.size.h).flex_none().rounded(10).border_1().border_color(t.border).shadow_lg().bg(t.popover))
      .overflow_hidden().text_color(t.foreground)
      .when(this.composer, (el) => el.child(h_flex().id("pe-version").h(20).flex_none().px(12).items_center().justify_end()
        .text_size(11).text_color(t.muted)
        .child(`v${VERSION}`)))
      .child(header)
      .when(Boolean(card), (el) => el.child(card))
      .when(Boolean(importCard), (el) => el.child(importCard))
      .when(Boolean(this.ed && this.consent), (el) => el.child(v_flex().id("pe-consent").flex_none().mx(8).mt(8).p(8).gap(6).rounded(6)
        .border_1().border_color(t.border).bg(t.raised).text_size(12)
        .child(div().text_color(t.foreground).child("要在本机保存已发送 Prompt 的历史吗？内容可能含密钥、代码等敏感信息；只存在本机 data/prompt-editor，每个 Agent 最多 50 条，随时可以关闭和清空。不保存的话，也只留最近一次发送的原文，用来恢复和核实。"))
        .child(h_flex().gap(6)
          .child(button("pe-consent-yes", "保存历史", (_e, cx) => this.setHistory(true, cx)))
          .child(button("pe-consent-no", "不保存", (_e, cx) => this.setHistory(false, cx))))))
      .when(Boolean(this.ed && this.showTemplates), (el) => el.child(this.templatePanel(t, button)))
      .when(Boolean(this.ed && this.showHistory), (el) => el.child(this.historyPanel(t, button)))
      .child(this.ed
        ? v_flex().id("pe-body").key_context(["PeBody", hasFields && "pe_fields", canMode && "pe_mode"].filter(Boolean).join(" ")).flex_1().min_h(0).p(8).gap(6)
          .on_mouse_down("left", stop).on_drop((e, cx) => { cx.spawn(async (cx) => this.addFiles(e.paths ?? [], cx)); })
          .when(pics.length > 0, (el) => el.child(h_flex().id("pe-images").flex_none().gap(6).children(pics.map(([n, path]) => v_flex().id(`pe-img-${n}`).flex_none().items_center()
            .child(image(path.startsWith(`${appHome()}/`) ? path.slice(appHome().length + 1) : path).h(48).w(72))
            .child(div().text_size(11).text_color(t.dim).child(`#${n}`))))))
          .child(Editor.new(this.ed).size_full())
        : div().flex_1())
      .child(footer);

    return div().id("pe-root").key_context("PromptEditor").track_focus(this.handle).when(this.composer, (el) => el.size_full())
      .on_action(SEND, (_e, cx) => this.onSend(cx))
      .on_action(NEXT_FIELD, () => this.jump())
      .on_action(CYCLE_MODE, (_e, cx) => this.cycleMode(cx))
      .on_action(TEMPLATES, (_e, cx) => this.ed && this.toggleTemplates(cx))
      .when(Boolean(this.drag), (el) => el.w(this.size.w + CAPTURE).h(this.size.h + CAPTURE)
        .on_mouse_move((e, cx) => this.resizeTo(e, cx))
        .on_mouse_up("left", (_e, cx) => this.endDrag(cx))
        .on_hover((hovered, cx) => { if (!hovered) this.endDrag(cx); })
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.endDrag(cx); }))
      .on_key_down((e, cx) => {
        if (e.keystroke !== "escape" || e.is_held) return;
        cx.stop_propagation();
        this.onEscape(cx);
      })
      .child(panel);
  }
}
