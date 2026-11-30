// 测试桩：模拟 Herdr 给 mod 的宿主环境。hooks.mjs 把 "herdr" "gpui-kit" "gpui-base" "fs/promises" 都指到这里。
// 只模拟 prompt-editor 用到的部分；行为以 compatibility.md 里的实测为准（例如 getItem 缺键返回 undefined、
// set_value 不触发 change、预编辑文字在 value() 里但不触发 change、writeTextFile 是 CAS 且上限 1 MiB）。

const MiB = 1024 * 1024;
const utf8 = (s) => Buffer.byteLength(s, "utf8");

class MemStorage {
  constructor() { this.m = new Map(); }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.get(k); }          // 实测：缺键返回 undefined
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  clear() { this.m.clear(); }
  flush() { return Promise.resolve(); }
}

export const host = {
  reset() {
    Object.assign(host, {
      props: undefined, focused: null, agents: [], terminals: [], panes: [], platform: "linux",
      files: new Map(), writes: [], runs: [], overlays: [], closed: [], bindings: [], timers: [], clipboard: null,
      hc: async () => ({ code: 1, stdout: "", stderr: '{"error":{"kind":"unavailable","message":"no hc in test"}}' }),
      hcCalls: [], legacyEditor: false, noFocusEvents: false, editors: [], failWrite: null, hangWrites: 0, readdirFails: false, lsFails: false, eventCx: makeCx(),
      // 终端光标（terminal.select at: "cursor" 选中的格子）；null：选不上（终端没显示）。默认在框里文字后面，即真打的字
      cursor: { row: 40, col: 30 }, commands: [{ name: "terminal.select" }, { name: "terminal.clear_selection" }],
      // exec 的替身：返回 undefined 就按默认处理（mkdir / cp / rm 成功，读剪贴板看 clipboardImage）
      execCalls: [], execFn: null, clipboardImage: false,
    });
    globalThis.localStorage = new MemStorage();
    globalThis.sessionStorage = new MemStorage();
  },
  // 跑到期的定时器（after 只跑一次）
  runTimers() {
    for (const t of host.timers.splice(0)) if (!t.cancelled) { t.fn(t.cx); if (t.every) host.timers.push(t); }
  },
  async settle(rounds = 20) { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); },
  newStorage: () => new MemStorage(),
};
host.reset();

// ---------- herdr ----------
export const props = () => host.props;
export const focused = () => host.focused;
export const agents = () => host.agents;
export const terminals = () => host.terminals;
export const panes = () => host.panes;
export const appHome = () => "/app";
export const settings = () => ({});
export const nextCommand = () => new Promise(() => {});
export const window = () => ({ platform: host.platform });
export const theme = () => new Proxy({}, { get: (_t, k) => (typeof k === "string" ? `#${k}` : undefined) });
export const commands = () => host.commands;
export function run(name, args) {
  host.runs.push([name, args]);
  const t = host.terminals.find((x) => x.address === args?.terminal);
  if (t && name === "terminal.select") t.selection = host.cursor && { start: host.cursor, end: host.cursor };
  if (t && name === "terminal.clear_selection") t.selection = null;
  return null;
}
export function openOverlay(spec) { host.overlays.push(spec); return `ov-${host.overlays.length}`; }
export function closeOverlay(id) { host.closed.push(id); return null; }
export async function hc(args) { host.hcCalls.push(args); return host.hc(args); }
export async function exec(cmd, args, opts) {
  host.execCalls.push([cmd, args, opts]);
  const custom = host.execFn?.(cmd, args, opts);
  if (custom !== undefined) return custom;
  if (cmd === "ls" && !host.lsFails) return { code: 0, stdout: (await listDir(args.at(-1))).join("\n") + "\n", stderr: "" };
  if (cmd === "mkdir" || cmd === "cp" || cmd === "rm") return { code: 0, stdout: "", stderr: "" };
  // 读剪贴板图片：macOS 的 osascript 成功时输出 ok；Linux 的 sh 脚本以退出码表示
  if (cmd === "osascript") return { code: 0, stdout: host.clipboardImage ? "ok\n" : "none\n", stderr: "" };
  if (cmd === "sh" && args[1]?.includes("xclip")) return { code: host.clipboardImage ? 0 : 1, stdout: "", stderr: "" };
  return { code: 1, stdout: "", stderr: `${cmd}: not available in test` };
}
export async function readTextFile(path) { return host.files.get(path) ?? null; }
export async function writeTextFile(path, text, expected) {
  if (host.failWrite) throw new Error(host.failWrite);
  // 实测：发起调用的 copy 关掉后，它挂起的宿主调用永远不会结束
  if (host.hangWrites > 0) { host.hangWrites--; return new Promise(() => {}); }
  if (utf8(text) > MiB) throw new Error("`herdr.writeTextFile`: Text file exceeds 1 MiB");
  if ((host.files.get(path) ?? null) !== expected) throw new Error("`herdr.writeTextFile`: The file changed outside Herdr. Reload before saving; your draft is still here.");
  host.files.set(path, text);
  host.writes.push([path, text]);
  return null;
}

// ---------- fs/promises ----------
export async function mkdir() {}
// 实测：app 目录不在 home 下时（自定义 HERDR_APP_HOME），fs.readdir 被拒，而且是同步抛错
export function readdir(dir) {
  if (host.readdirFails) throw new TypeError(`\`${dir}\` is outside every granted read root`);
  return listDir(dir);
}
async function listDir(dir) {
  const pre = dir.endsWith("/") ? dir : dir + "/";
  return [...host.files.keys()].filter((p) => p.startsWith(pre) && !p.slice(pre.length).includes("/")).map((p) => p.slice(pre.length));
}

// ---------- gpui-kit / gpui-base ----------
export class View {}

// 链式元素：记录 id、子节点、事件和 action，测试里可以按 id 找元素、读文字、触发点击。
function el(kind) {
  const node = { _kind: kind, _id: null, _kids: [], _on: {}, _act: {}, _p: {} };
  const proxy = new Proxy(node, {
    get(t, k) {
      if (k in t) return t[k];
      if (k === "then") return undefined;
      return (...a) => {
        if (k === "id") t._id = a[0];
        else if (k === "child") t._kids.push(a[0]);
        else if (k === "children") t._kids.push(...a[0]);
        else if (k === "when") { if (a[0]) a[1](proxy); }
        else if (k === "on_action") t._act[a[0]] = a[1];
        else if (k.startsWith("on_")) t._on[typeof a[0] === "string" && a.length > 1 ? `${k}:${a[0]}` : k] = a[a.length - 1];
        else t._p[k] = a.length <= 1 ? a[0] : a;
        return proxy;
      };
    },
  });
  return proxy;
}
export const div = () => el("div");
export const svg = () => el("svg");
export const image = (path) => { const e = el("image"); e._p.path = path; return e; };
export const v_flex = () => el("v_flex");
export const h_flex = () => el("h_flex");

class FakeEditor {
  constructor(o = {}) {
    this.text = o.value ?? ""; this.sel = { start: this.text.length, end: this.text.length };
    this.ls = {}; this.released = false; this.focusCount = 0; this.opts = o;
    if (host.legacyEditor) for (const m of ["focus", "selected_range", "set_selected_range", "replace"]) this[m] = undefined;
    host.editors.push(this);
  }
  alive() { if (this.released) throw new Error("this editor state has been released"); }
  value() { this.alive(); return this.text; }
  set_value(v) { this.alive(); this.text = v; this.sel = { start: v.length, end: v.length }; }   // 不触发 change
  on(ev, fn) { this.alive(); (this.ls[ev] ??= []).push(fn); return true; }
  emit(ev, e = {}) { for (const fn of this.ls[ev] ?? []) fn(e, host.eventCx); }
  focus() { this.alive(); this.focusCount++; if (!host.noFocusEvents) this.emit("focus"); }   // noFocusEvents：模拟 0.1.16，focus 事件不触发
  selected_range() { this.alive(); return { ...this.sel }; }
  set_selected_range(r) { this.alive(); this.sel = { ...r }; }
  replace(t) { this.alive(); this.text = this.text.slice(0, this.sel.start) + t + this.text.slice(this.sel.end); this.sel = { start: this.sel.start + t.length, end: this.sel.start + t.length }; this.emit("change"); }
  release() { this.released = true; return true; }
  // 测试用：像用户打字一样替换选区，并触发 change
  type(t) { this.alive(); this.text = this.text.slice(0, this.sel.start) + t + this.text.slice(this.sel.end); this.sel = { start: this.sel.start + t.length, end: this.sel.start + t.length }; this.emit("change"); }
  // 测试用：输入法预编辑，文字进了 value() 但不触发 change
  compose(t) { this.text = this.text.slice(0, this.sel.start) + t + this.text.slice(this.sel.end); }
}
export const EditorState = { new: (o) => new FakeEditor(o) };
export const Editor = { new: (state) => { const e = el("editor"); e._p.state = state; return e; } };
export const InputState = { new: (o) => new FakeEditor(o) };
export const Input = { new: (state) => { const e = el("input"); e._p.state = state; return e; } };

// cx：dead 之后任何调用都抛错，模拟 copy 关闭或热更新后的 AsyncContext。
export function makeCx() {
  const cx = {
    dead: false, notifies: 0,
    check() { if (cx.dead) throw new Error("stale cx: this copy was closed or reloaded"); },
    notify() { cx.check(); cx.notifies++; },
    spawn(body) { cx.check(); const p = Promise.resolve().then(() => body(cx)).catch((e) => { if (!/stale cx/.test(String(e))) throw e; }); return { cancel() {}, is_done: () => false, p }; },
    timer: {
      after(ms, fn) { cx.check(); const t = { ms, fn, cx, cancelled: false, cancel() { t.cancelled = true; } }; host.timers.push(t); return t; },
      every(ms, fn) { cx.check(); const t = { ms, fn, cx, every: true, cancelled: false, cancel() { t.cancelled = true; } }; host.timers.push(t); return t; },
    },
    focus_handle() { return { focus() {}, is_focused: () => false }; },
    bind_keys(b) { cx.check(); host.bindings.push(...b); return b.length; },
    sleep() { cx.check(); return Promise.resolve(); },
    stop_propagation() {},
    write_to_clipboard(t) { host.clipboard = t; },
    read_from_clipboard() { return host.clipboard ?? undefined; },
  };
  return cx;
}
