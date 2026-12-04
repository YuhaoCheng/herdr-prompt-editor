// prompt-editor 的 node 测试：mock 掉 Herdr 宿主（见 fake-host.mjs），跑真实的 main.js。
// 用法（在仓库根目录）：node --test tests/prompt-editor.test.mjs
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";

register("./hooks.mjs", import.meta.url);
const { host, makeCx } = await import("./fake-host.mjs");
const MAIN = new URL("../main.js", import.meta.url).href;
let n = 0;
const load = () => import(`${MAIN}?t=${++n}`);   // 每次一个新的模块实例，相当于热更新
const SEND = "prompt_editor::Send";
const FILE = "/app/data/prompt-editor/v2/t6.json";

// ---------- 测试夹具 ----------
function agentT6({ pid = 222, app = "claude-code" } = {}) {
  host.focused = { space: "s1", tab: "tb1", pane: "p1", terminal: "t6", shown: null, agent: "t6", cwd: "/w" };
  host.agents = [{ address: "t6", pane: "p1", space: "s1", space_name: "work", tab: "tb1", tab_index: 1, tab_name: "1", status: "idle", app, program: { name: "Claude Code" }, title: "", seq: 1, focused: true }];
  host.terminals = [{ address: "t6", created_ms: 111, foreground: { pid, name: "node", argv: ["node"] }, status: "idle", report: { app, state: "idle" }, state: "live", turn: 3 }];
  host.panes = [{ pane: "p1", terminal: "t6", tab: "tb1", focused: true }];
}

// 假 core：get 返回当前状态，send 交给 opts.send 决定结果
// 把输入框内容画进真实的 Claude Code 截屏（tests/fixtures/claude-empty.txt）
const EMPTY_SCREEN = readFileSync(new URL("./fixtures/claude-empty.txt", import.meta.url), "utf8");
// Claude Code 的四种权限模式，按 Shift+Tab 的切换顺序（实测见 compatibility.md）
const MODE_LINES = ["  ⏵⏵ auto mode on (shift+tab to cycle)", "  ⏸ manual mode on · ? for shortcuts", "  ⏵⏵ accept edits on (shift+tab to cycle)", "  ⏸ plan mode on (shift+tab to cycle)"];
function screen(box, mode = 0) {
  const rows = box.split("\n").map((l, i) => (i === 0 ? `❯\u00a0${l}` : l === "" ? "" : `  ${l}`));
  return EMPTY_SCREEN.replace("❯\u00a0\n", rows.join("\n") + "\n").replace(MODE_LINES[0], MODE_LINES[mode % 4]);
}

function core(opts = {}) {
  const st = { state: "live", status: { app: "claude-code", state: "idle" }, pid: 222, created: 111, box: "", mode: 0, keysPressed: [], ...opts };
  host.hc = async (args) => {
    if (args[0] === "read") return st.read ? st.read(args) : { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text: screen(st.box || st.suggestion || "", st.mode) }), stderr: "" };   // 框空着时显示 Claude 的建议（suggestion），按键删不掉它
    if (args[0] === "keys") {
      const keys = args.slice(args.indexOf("--") + 2);
      st.keysPressed.push(...keys);
      if (st.keys) return st.keys(args);
      if (keys.includes("ctrl+u")) st.box = st.stuck ? st.box.slice(0, -1) : "";   // stuck：每次只删掉一个字，删不干净
      st.mode += keys.filter((k) => k === "shift+tab").length;
      return { code: 0, stdout: '{"status":"idle","turn":3}', stderr: "" };
    }
    if (args[0] === "get") {
      if (st.getError) return { code: 3, stdout: "", stderr: JSON.stringify({ error: st.getError }) };
      return { code: 0, stdout: JSON.stringify({ address: "t6", state: st.state, status: st.status, turn: 3, created_ms: st.created, foreground: { pid: st.pid } }), stderr: "" };
    }
    if (args[0] === "send") return st.send ? st.send(args) : { code: 0, stdout: '{"started":true,"status":"idle","turn":3}', stderr: "" };
    if (args[0] === "put") return st.put ? st.put(args) : { code: 0, stdout: JSON.stringify({ bytes: 1, path: `/far/${args.at(-1).split("/").pop()}` }), stderr: "" };
    throw new Error(`unexpected hc ${args}`);
  };
  return st;
}
const sends = () => host.hcCalls.filter((a) => a[0] === "send");
const disk = (f = FILE) => JSON.parse(host.files.get(f) ?? "null");

function walk(node, fn) {
  if (!node || typeof node !== "object") return;
  fn(node);
  for (const k of node._kids ?? []) walk(k, fn);
}
async function mount(mod, props) {
  host.props = props;
  const cx = makeCx();
  host.eventCx = cx;
  const view = new mod.default();
  view.init(props, cx);
  await host.settle();
  const tree = () => view.render(cx);
  const find = (pred) => { let hit = null; walk(tree(), (e) => { if (!hit && pred(e)) hit = e; }); return hit; };
  const ui = {
    view, cx, tree,
    ed: () => find((e) => e._kind === "editor")?._p.state,
    text: () => { const out = []; walk(tree(), (e) => out.push(...e._kids.filter((k) => typeof k === "string"))); return out.join("\n"); },
    send: () => find((e) => e._act?.[SEND])._act[SEND]({ action: SEND }, cx),
    click: (id) => { const e = find((x) => x._id === id); assert.ok(e, `找不到元素 ${id}`); (e._on.on_click ?? e._on["on_mouse_down:left"])({ click_count: 1, modifiers: {} }, cx); },
    has: (id) => !!find((x) => x._id === id),
    key: (keystroke) => find((e) => e._on.on_key_down)._on.on_key_down({ keystroke, key: keystroke }, cx),
    close: async () => { await view.close?.(cx); cx.dead = true; },
  };
  return ui;
}
async function sendAndSettle(ui) { ui.send(); await host.settle(); }

beforeEach(() => { host.reset(); agentT6(); core(); });

// ---------- clean() ----------
test("clean：CRLF/CR 变 \\n，去掉 C0/C1 控制符，保留 \\n \\t、中文和代码块", async () => {
  const { clean } = await load();
  assert.equal(clean("a\r\nb\rc"), "a\nb\nc");
  assert.equal(clean("x\x1b[31my\x03z\x7f\x9b"), "x[31myz");
  assert.equal(clean("中文\t```js\nconst a = 1;\n```"), "中文\t```js\nconst a = 1;\n```");
});

// ---------- ⌘↩ ----------
test("⌘↩ 绑定只作用于本编辑器（PromptEditor > Input），Linux 上额外绑 ctrl-enter", async () => {
  const ui = await mount(await load());
  const keys = host.bindings.filter((b) => b.action === SEND);
  assert.deepEqual(keys.map((b) => [b.keystroke, b.context]).sort(), [["cmd-enter", "PromptEditor > Input"], ["ctrl-enter", "PromptEditor > Input"]]);
  assert.equal(ui.tree()._p.key_context, "PromptEditor");
});

test("macOS 上只绑 cmd-enter", async () => {
  host.platform = "macos";
  await mount(await load());
  assert.deepEqual(host.bindings.filter((b) => b.action === SEND).map((b) => b.keystroke), ["cmd-enter"]);
});

test("⌘↩ 发送编辑器原文，不追加换行，参数数组不经 shell", async () => {
  const ui = await mount(await load());
  ui.ed().type("a\nb `id` $(x)");
  await sendAndSettle(ui);
  assert.deepEqual(sends(), [["send", "--json", "--if", "idle", "--", "t6", "a\nb `id` $(x)"]]);
});

test("输入法组词中（value 里有预编辑但没触发 change）不发送", async () => {
  const ui = await mount(await load());
  ui.ed().type("ab");
  ui.ed().compose("你好");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.match(ui.text(), /输入法/);
});

test("连按两次 ⌘↩ 只发一次", async () => {
  let release;
  core({ send: () => new Promise((r) => { release = () => r({ code: 0, stdout: '{"started":true}', stderr: "" }); }) });
  const ui = await mount(await load());
  ui.ed().type("hi");
  ui.send(); await host.settle();
  ui.send(); await host.settle();
  release(); await host.settle();
  assert.equal(sends().length, 1);
});

// ---------- 发送状态持久化 ----------
test("调用 hc send 之前，sending 状态已写盘", async () => {
  let seen = null;
  core({ send: () => { seen = disk(); return { code: 0, stdout: '{"started":true}', stderr: "" }; } });
  const ui = await mount(await load());
  ui.ed().type("persist me");
  await sendAndSettle(ui);
  assert.equal(seen.attempt.status, "sending");
  assert.equal(seen.attempt.prompt, "persist me");
  assert.equal(seen.attempt.beforeTurn, 3);
  assert.deepEqual(seen.attempt.fp, { created: 111, pid: 222, app: "claude-code" });
});

test("发送中关窗：记为待确认；重开后拦住新发送，不自动重发", async () => {
  core({ send: () => new Promise(() => {}) });
  const mod = await load();
  const a = await mount(mod);
  a.ed().type("first");
  a.send(); await host.settle();
  await a.close();
  assert.equal(disk().attempt.status, "unknown");
  const b = await mount(mod);
  assert.match(b.text(), /待确认/);
  b.ed().type("second");
  await sendAndSettle(b);
  assert.equal(sends().length, 1);
});

test("热更新后磁盘上遗留的 sending 记为待确认，不自动重发", async () => {
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "", attempt: { id: "a1", address: "t6", prompt: "orphan", status: "sending", createdAt: 1, updatedAt: 1 } }));
  const ui = await mount(await load());
  await host.settle();
  assert.match(ui.text(), /待确认/);
  ui.ed().type("next");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
});

test("started=false：标记为已提交未确认，编辑器清空但保留可恢复副本", async () => {
  core({ send: () => ({ code: 0, stdout: '{"started":false,"status":"done","turn":3}', stderr: "" }) });
  const ui = await mount(await load());
  ui.ed().type("maybe");
  await sendAndSettle(ui);
  assert.equal(disk().attempt.status, "submitted");
  assert.equal(disk().attempt.prompt, "maybe");
  assert.equal(ui.ed().value(), "");
  assert.match(ui.text(), /未确认/);
  ui.click("pe-restore");
  assert.equal(ui.ed().value(), "maybe");
});

test("started=true：已开始处理，编辑器清空", async () => {
  const ui = await mount(await load());
  ui.ed().type("go");
  await sendAndSettle(ui);
  assert.equal(disk().attempt.status, "started");
  assert.equal(ui.ed().value(), "");
});

test("确定没打字的错误记为 failed：草稿还在，可以直接再发", async () => {
  let fail = true;
  core({ send: () => fail ? { code: 3, stdout: "", stderr: '{"error":{"kind":"status_mismatch","message":"t6 is working, not idle","hint":"nothing was typed"}}' } : { code: 0, stdout: '{"started":true}', stderr: "" } });
  const ui = await mount(await load());
  ui.ed().type("retry ok");
  await sendAndSettle(ui);
  assert.equal(disk().attempt.status, "failed");
  assert.equal(ui.ed().value(), "retry ok");
  fail = false;
  await sendAndSettle(ui);
  assert.equal(sends().length, 2);
});

test("hc 抛异常（超时）或返回无法解析：一律待确认", async () => {
  for (const send of [() => { throw new Error("`herdr.hc`: hc took longer than 30 s and was stopped"); }, () => ({ code: 0, stdout: "not json", stderr: "" }), () => ({ code: 1, stdout: "", stderr: "connection reset" })]) {
    host.reset(); agentT6(); core({ send });
    const ui = await mount(await load());
    ui.ed().type("x");
    await sendAndSettle(ui);
    assert.equal(disk().attempt.status, "unknown", String(send));
    assert.equal(ui.ed().value(), "x");
  }
});

test("待确认可以手动解决：已收到 → 放行；没收到 → 点了才重发原文", async () => {
  let n = 0;
  core({ send: () => (++n === 1 ? new Promise(() => {}) : { code: 0, stdout: '{"started":true}', stderr: "" }) });
  const mod = await load();
  const a = await mount(mod);
  a.ed().type("lost?");
  a.send(); await host.settle();
  await a.close();
  const b = await mount(mod);
  const realNow = Date.now;
  Date.now = () => realNow() + 70_000;   // 等原来那次在 core 里排队的时间过去
  try { b.click("pe-resend"); await host.settle(); } finally { Date.now = realNow; }
  assert.deepEqual(sends().map((s) => s.at(-1)), ["lost?", "lost?"]);
  assert.equal(disk().attempt.status, "started");
});

test("待确认刚产生时点重发：原来那次可能还在 core 里排队，先不发", async () => {
  core({ send: () => new Promise(() => {}) });
  const mod = await load();
  const a = await mount(mod);
  a.ed().type("held");
  a.send(); await host.settle();
  await a.close();
  const b = await mount(mod);
  b.click("pe-resend"); await host.settle();
  assert.equal(sends().length, 1);
  assert.match(b.text(), /排队/);
});

test("待确认点「已收到」后可以发新内容", async () => {
  core({ send: () => new Promise(() => {}) });
  const mod = await load();
  const a = await mount(mod);
  a.ed().type("one");
  a.send(); await host.settle();
  await a.close();
  core();
  const b = await mount(mod);
  b.click("pe-ok"); await host.settle();
  assert.equal(disk().attempt.status, "confirmed");
  assert.equal(b.ed().value(), "one");   // 待确认的那条还留在草稿里
  b.ed().set_selected_range({ start: 0, end: 3 });
  b.ed().type("two");
  await sendAndSettle(b);
  assert.deepEqual(sends().map((s) => s.at(-1)), ["one", "two"]);
});

// ---------- Agent 身份 ----------
test("同一终端里 Agent 进程换了（pid 变）：拒发，重新锁定后才能发", async () => {
  const st = core({ pid: 999 });
  const ui = await mount(await load());
  ui.ed().type("who are you");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.match(ui.text(), /重新锁定/);
  host.terminals[0].foreground.pid = 999;
  ui.click("pe-relock");
  await sendAndSettle(ui);
  assert.equal(sends().length, 1);
  assert.equal(st.pid, 999);
});

for (const [name, opts, re] of [
  ["Agent 退回 shell（没有状态）", { status: null }, /shell/],
  ["Agent 正在等人处理（blocked）", { status: { app: "claude-code", state: "blocked", kind: "permission" } }, /等你处理/],
  ["终端已退出", { state: "finished" }, /已退出/],
  ["终端不存在", { getError: { kind: "not_found", message: "no terminal" } }, /不存在/],
  ["换成了另一种 Agent", { status: { app: "codex", state: "idle" } }, /变了/],
]) {
  test(`${name}：不发送，记为 failed，草稿保留`, async () => {
    core(opts);
    const ui = await mount(await load());
    ui.ed().type("keep me");
    await sendAndSettle(ui);
    assert.equal(sends().length, 0);
    assert.equal(disk().attempt.status, "failed");
    assert.equal(ui.ed().value(), "keep me");
    assert.match(ui.text(), re);
  });
}

// ---------- 生命周期 ----------
test("关窗后：防抖定时器取消、编辑器释放，迟到的 hc 结果不碰旧编辑器", async () => {
  let release;
  core({ send: () => new Promise((r) => { release = () => r({ code: 0, stdout: '{"started":true}', stderr: "" }); }) });
  const ui = await mount(await load());
  const ed = ui.ed();
  ed.type("bye");
  ui.send(); await host.settle();
  ed.type("!");
  await ui.close();
  assert.ok(ed.released);
  assert.ok(host.timers.filter((t) => t.cx === ui.cx).every((t) => t.cancelled));
  release(); await host.settle();
  assert.equal(disk().attempt.status, "unknown");
  assert.equal(disk().draft, "bye!");
});

test("发送途中改了草稿：成功后不清空用户新输入的内容", async () => {
  let release;
  core({ send: () => new Promise((r) => { release = () => r({ code: 0, stdout: '{"started":true}', stderr: "" }); }) });
  const ui = await mount(await load());
  ui.ed().type("v1");
  ui.send(); await host.settle();
  ui.ed().type(" and more");
  release(); await host.settle();
  assert.equal(ui.ed().value(), "v1 and more");
});

test("草稿按终端分开保存，防抖写盘", async () => {
  const mod = await load();
  const a = await mount(mod);
  a.ed().type("for t6");
  host.runTimers(); await host.settle();
  assert.equal(disk().draft, "for t6");
});


// ---------- Phase 2：草稿迁移与历史 ----------
const SETTINGS = "/app/data/prompt-editor/v2/_settings.json";
const T7 = "/app/data/prompt-editor/v2/t7.json";
function focusT7() {
  host.agents.push({ address: "t7", pane: "p2", space: "s1", space_name: "work", tab: "tb1", tab_index: 1, tab_name: "1", status: "idle", app: "codex", program: { name: "Codex" }, title: "", seq: 2, focused: false });
  host.terminals.push({ address: "t7", created_ms: 333, foreground: { pid: 444 }, status: "idle", report: { app: "codex", state: "idle" }, state: "live", turn: 1 });
  host.focused = { ...host.focused, pane: "p2", terminal: "t7", agent: "t7" };
}
const historyOn = () => host.files.set(SETTINGS, JSON.stringify({ history: true }));
const input = (ui) => { let s = null; walk(ui.tree(), (e) => { if (e._kind === "input") s = e._p.state; }); return s; };

test("迁移：v0.1 的 localStorage 草稿被读进来，旧键保留以便回滚", async () => {
  localStorage.setItem("draft:t6", "old v1 draft");
  const ui = await mount(await load());
  await host.settle();
  assert.equal(ui.ed().value(), "old v1 draft");
  ui.ed().type(" + more");
  host.runTimers(); await host.settle();
  assert.equal(disk().draft, "old v1 draft + more");
  assert.equal(localStorage.getItem("draft:t6"), "old v1 draft");
});

test("迁移只在 v2 文件不存在时做，不会覆盖 v2 草稿", async () => {
  localStorage.setItem("draft:t6", "old v1 draft");
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "v2 draft" }));
  const ui = await mount(await load());
  await host.settle();
  assert.equal(ui.ed().value(), "v2 draft");
});

test("A/B 两个 Agent 的草稿互不覆盖", async () => {
  const mod = await load();
  const a = await mount(mod);
  a.ed().type("for A");
  await a.close();
  focusT7();
  const b = await mount(mod);
  await host.settle();
  assert.equal(b.ed().value(), "");
  b.ed().type("for B");
  await b.close();
  agentT6();
  const a2 = await mount(mod);
  await host.settle();
  assert.equal(a2.ed().value(), "for A");
  assert.equal(disk(T7).draft, "for B");
});

test("历史默认不记录，发送后先征求同意；同意后补记这一条", async () => {
  const ui = await mount(await load());
  ui.ed().type("secret-ish");
  await sendAndSettle(ui);
  assert.deepEqual(disk().history ?? [], []);
  assert.match(ui.text(), /保存.*历史/);
  ui.click("pe-consent-yes"); await host.settle();
  assert.equal(disk(SETTINGS).history, true);
  assert.deepEqual(disk().history.map((h) => [h.id, h.text, h.status]), [[disk().attempt.id, "secret-ish", "started"]]);
});

test("历史关闭时不记录，也不再询问", async () => {
  host.files.set(SETTINGS, JSON.stringify({ history: false }));
  const ui = await mount(await load());
  ui.ed().type("nope");
  await sendAndSettle(ui);
  assert.deepEqual(disk().history ?? [], []);
  assert.doesNotMatch(ui.text(), /保存.*历史/);
});

test("历史按时间倒序；同一次发送重发后只有一条，状态跟着更新", async () => {
  historyOn();
  let n = 0;
  core({ send: () => (++n === 2 ? new Promise(() => {}) : { code: 0, stdout: '{"started":true}', stderr: "" }) });
  const mod = await load();
  const a = await mount(mod);
  a.ed().type("first");
  await sendAndSettle(a);
  a.ed().type("second");
  a.send(); await host.settle();
  await a.close();
  const b = await mount(mod);
  const realNow = Date.now;
  Date.now = () => realNow() + 70_000;
  try { b.click("pe-resend"); await host.settle(); } finally { Date.now = realNow; }
  assert.deepEqual(disk().history.map((h) => [h.text, h.status]), [["second", "started"], ["first", "started"]]);
});

test("每个 Agent 最多 50 条，超出丢最旧的", async () => {
  historyOn();
  const old = Array.from({ length: 50 }, (_, i) => ({ id: `h${i}`, address: "t6", app: "claude-code", time: 1000 - i, text: `old ${i}`, status: "started" }));
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "", history: old }));
  const ui = await mount(await load());
  ui.ed().type("newest");
  await sendAndSettle(ui);
  const h = disk().history;
  assert.equal(h.length, 50);
  assert.equal(h[0].text, "newest");
  assert.equal(h.at(-1).text, "old 48");
});

test("单个文件不超过 1 MiB：历史太大时丢最旧的", async () => {
  historyOn();
  const big = "长".repeat(30_000);   // 每条约 90 KB
  const old = Array.from({ length: 12 }, (_, i) => ({ id: `h${i}`, address: "t6", app: "claude-code", time: 1000 - i, text: `${i} ${big}`, status: "started" }));
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "", history: old }));
  const ui = await mount(await load());
  ui.ed().type("tiny");
  await sendAndSettle(ui);
  const text = host.files.get(FILE);
  assert.ok(Buffer.byteLength(text) <= 1024 * 1024);
  assert.ok(disk().history.length < 13);
  assert.equal(disk().history[0].text, "tiny");
  assert.equal(disk().attempt.status, "started");
});

test("历史面板：搜索、载入（可撤销）、复制、删除单条", async () => {
  historyOn();
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "my draft", history: [
    { id: "a", address: "t6", app: "claude-code", time: 2, text: "fix the login bug", status: "started" },
    { id: "b", address: "t6", app: "claude-code", time: 1, text: "write tests", status: "submitted" },
  ] }));
  const ui = await mount(await load());
  await host.settle();
  ui.click("pe-history");
  assert.match(ui.text(), /fix the login bug/);
  assert.match(ui.text(), /write tests/);
  input(ui).type("login");
  assert.doesNotMatch(ui.text(), /write tests/);
  ui.click("pe-h-copy-a");
  assert.equal(host.clipboard, "fix the login bug");
  ui.click("pe-h-load-a");
  assert.equal(ui.ed().value(), "fix the login bug");
  ui.click("pe-h-del-a"); await host.settle();
  assert.deepEqual(disk().history.map((h) => h.id), ["b"]);
});

test("清空全部要点两次，清掉所有 Agent 的历史，草稿不动", async () => {
  historyOn();
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "keep", history: [{ id: "a", address: "t6", time: 1, text: "x", status: "started" }] }));
  host.files.set(T7, JSON.stringify({ v: 2, address: "t7", draft: "keep7", history: [{ id: "b", address: "t7", time: 1, text: "y", status: "started" }] }));
  const ui = await mount(await load());
  await host.settle();
  ui.click("pe-history");
  ui.click("pe-h-clear"); await host.settle();
  assert.equal(disk().history.length, 1);
  ui.click("pe-h-clear"); await host.settle();
  assert.deepEqual([disk().history, disk(T7).history], [[], []]);
  assert.deepEqual([disk().draft, disk(T7).draft], ["keep", "keep7"]);
});

test("关闭历史后不再追加", async () => {
  historyOn();
  const ui = await mount(await load());
  await host.settle();
  ui.click("pe-history");
  ui.click("pe-h-off"); await host.settle();
  assert.equal(disk(SETTINGS).history, false);
  ui.click("pe-history");
  ui.ed().type("after off");
  await sendAndSettle(ui);
  assert.deepEqual(disk().history ?? [], []);
});

test("存储文件损坏：不崩溃，坏文件另存一份，照常可用", async () => {
  host.files.set(FILE, "{ not json");
  const ui = await mount(await load());
  await host.settle();
  assert.equal(ui.ed().value(), "");
  assert.ok([...host.files.keys()].some((k) => k.startsWith(FILE + ".corrupt-") && host.files.get(k) === "{ not json"));
  ui.ed().type("works");
  await sendAndSettle(ui);
  assert.equal(disk().attempt.status, "started");
});

// ---------- Phase 3：浮窗 + 底部 Composer ----------
async function openCold(mod, props) {   // 不等存储读完就返回，用来测竞态
  host.props = props;
  const cx = makeCx();
  const view = new mod.default();
  view.init(props, cx);
  return { view, cx };
}

test("打开后立刻关（草稿还没读出来）：不会把磁盘上的草稿清空", async () => {
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "precious" }));
  const { view, cx } = await openCold(await load());
  await view.close(cx);
  await host.settle();
  assert.equal(disk().draft, "precious");
});

const composerProps = (extra = {}) => ({ mode: "composer", tab: "tb1", target: { address: "t6", app: "claude-code", name: "Claude Code", where: "work / 1", fp: { created: 111, pid: 222, app: "claude-code" } }, ...extra });

test("浮窗 → 底部：在目标 pane 下方 split 一个 mod pane，带上目标和草稿选区，关掉浮窗，不发送", async () => {
  host.props = { overlay: "ov-x" };
  const ui = await mount(await load(), { overlay: "ov-x" });
  ui.ed().type("draft here");
  ui.ed().set_selected_range({ start: 0, end: 5 });
  ui.click("pe-mode"); await host.settle();
  const split = host.runs.find(([n]) => n === "pane.split");
  assert.deepEqual(split[1], { direction: "down", pane: "p1", mod: "prompt-editor", props: composerProps({ fromSwitch: true }) });
  assert.deepEqual(host.closed, ["ov-x"]);
  assert.equal(disk(SETTINGS).mode, "composer");
  assert.deepEqual(disk().sel, { start: 0, end: 5 });
  assert.equal(sends().length, 0);
});

test("底部 Composer：目标来自 props（不看当前焦点），草稿和选区接上，延迟聚焦编辑器", async () => {
  const mod = await load();
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "hello world", sel: { start: 6, end: 11 } }));
  host.focused = { space: "s1", tab: "tb9", pane: "px", terminal: "t99", shown: null };
  const ui = await mount(mod, composerProps());
  assert.match(ui.text(), /Claude Code · t6/);
  assert.equal(ui.ed().value(), "hello world");
  assert.deepEqual(ui.ed().selected_range(), { start: 6, end: 11 });
  const before = ui.ed().focusCount;
  host.runTimers();
  assert.ok(ui.ed().focusCount > before);
});

test("底部 → 浮窗：开浮窗（同一目标），关掉自己的 pane", async () => {
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  const ui = await mount(await load(), composerProps());
  ui.ed().type("x");
  ui.click("pe-mode"); await host.settle();
  assert.deepEqual(host.overlays.map((o) => [o.mod, o.kind, o.key, o.props.target.address]), [["prompt-editor", "window", "prompt-editor", "t6"]]);
  assert.deepEqual(host.runs.filter(([n]) => n === "pane.close"), [["pane.close", { pane: "pc" }]]);
});

test("来回切换 20 次：草稿不变、不发送、目标不变", async () => {
  const mod = await load();
  let ui = await mount(mod, { overlay: "ov" });
  ui.ed().type("stable draft");
  for (let i = 0; i < 20; i++) {
    ui.click("pe-mode"); await ui.close();
    const next = i % 2 === 0 ? host.runs.at(-1)[1].props : { ...host.overlays.at(-1).props, overlay: "ov" };
    host.focused = { space: "s1", tab: "tb1", pane: "px", terminal: null, shown: null };   // 焦点已经跑到别处
    host.panes = [{ pane: "p1", terminal: "t6", tab: "tb1" }, { pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" }];
    ui = await mount(mod, next);
    assert.equal(ui.ed().value(), "stable draft");
    assert.match(ui.text(), /· t6 ·/);
  }
  assert.equal(sends().length, 0);
});

test("发送中不能切换模式", async () => {
  core({ send: () => new Promise(() => {}) });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("busy");
  ui.send(); await host.settle();
  ui.click("pe-mode"); await host.settle();
  assert.equal(host.runs.filter(([n]) => n === "pane.split").length, 0);
  assert.match(ui.text(), /发送中/);
});

test("模式偏好在各个 copy 之间共享：从 Composer 切回浮窗后，⌘⇧E 打开的是浮窗", async () => {
  host.files.set(SETTINGS, JSON.stringify({ mode: "composer" }));
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  const mod = await load();
  const c = await mount(mod, composerProps());
  c.click("pe-mode"); await host.settle();
  await c.close();   // Herdr 执行 pane.close 时会调 close()
  host.panes = host.panes.filter((x) => x.pane !== "pc");
  assert.equal(disk(SETTINGS).mode, "window");
  host.runs = [];
  globalThis.localStorage = host.newStorage();   // ⌘⇧E 打开的是另一个 copy，localStorage 不同
  const w = await mount(mod, { overlay: "ov" });
  assert.equal(host.runs.filter(([n]) => n === "pane.split").length, 0);
  assert.ok(w.ed());
});

test("⌘⇧E（偏好底部）：直接在聚焦的 Agent 下面开 Composer，浮窗不留", async () => {
  host.files.set(SETTINGS, JSON.stringify({ mode: "composer" }));
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "kept" }));
  await mount(await load(), { overlay: "ov-y" });
  assert.equal(host.runs.find(([n]) => n === "pane.split")[1].props.target.address, "t6");
  assert.deepEqual(host.closed, ["ov-y"]);
  assert.equal(disk().draft, "kept");
});

test("⌘⇧E：这个 tab 已经有这个 Agent 的 Composer 就聚焦它，不再开新的", async () => {
  host.files.set(SETTINGS, JSON.stringify({ mode: "composer" }));
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  const mod = await load();
  await mount(mod, composerProps());
  host.runs = [];
  await mount(mod, { overlay: "ov" });
  assert.deepEqual(host.runs.filter(([n]) => n.startsWith("pane.")), [["pane.focus", { pane: "pc" }]]);
});

test("⌘⇧E：焦点在 Composer 上时，关掉它（切换语义）", async () => {
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  host.focused = { space: "s1", tab: "tb1", pane: "pc", terminal: null, shown: null };
  await mount(await load(), { overlay: "ov" });
  assert.deepEqual(host.runs, [["pane.close", { pane: "pc" }]]);
  assert.deepEqual(host.closed, ["ov"]);
});

test("Composer 里按 Esc：关自己的 pane，草稿留着", async () => {
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  const ui = await mount(await load(), composerProps());
  ui.ed().type("keep");
  ui.key("escape"); await host.settle();
  assert.deepEqual(host.runs.filter(([n]) => n === "pane.close"), [["pane.close", { pane: "pc" }]]);
  await ui.close();
  assert.equal(disk().draft, "keep");
});

test("浮窗尺寸钳在上下限内；指针离开捕获区就结束拖动", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  const grip = () => { let g; walk(ui.tree(), (e) => { if (e._id === "pe-grip") g = e; }); return g; };
  const root = () => ui.tree();
  grip()._on["on_mouse_down:left"]({ position: { x: 0, y: 0 } }, ui.cx);
  root()._on.on_mouse_move({ position: { x: 99999, y: 99999 } }, ui.cx);
  assert.deepEqual([root()._kids[0]._p.w, root()._kids[0]._p.h], [1600, 1000]);
  root()._on.on_mouse_move({ position: { x: -99999, y: -99999 } }, ui.cx);
  assert.deepEqual([root()._kids[0]._p.w, root()._kids[0]._p.h], [420, 220]);
  root()._on.on_hover(false, ui.cx); await host.settle();
  assert.equal(root()._p.w, undefined);   // 捕获区撤掉了
  assert.deepEqual(disk(SETTINGS).size, { w: 420, h: 220 });
});

test("浮窗尺寸在各个 copy 之间共享；双击右下角把手恢复默认尺寸", async () => {
  host.files.set(SETTINGS, JSON.stringify({ size: { w: 1500, h: 900 } }));
  const ui = await mount(await load(), { overlay: "ov" });
  assert.deepEqual([ui.tree()._kids[0]._p.w, ui.tree()._kids[0]._p.h], [1500, 900]);
  let g; walk(ui.tree(), (e) => { if (e._id === "pe-grip") g = e; });
  g._on["on_mouse_down:left"]({ position: { x: 0, y: 0 }, click_count: 2 }, ui.cx); await host.settle();
  assert.deepEqual(disk(SETTINGS).size, { w: 720, h: 360 });
});

test("显示字数；点目标名定位到那个 Agent", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("你好 abc");
  assert.match(ui.text(), /6 字/);
  ui.click("pe-target");
  assert.deepEqual(host.runs.at(-1), ["agent.focus", { terminal: "t6" }]);
});

test("Composer 的 pane 有焦点、编辑器却没有（切走再切回来，期间不渲染）：渲染时把键盘交回编辑器", async () => {
  historyOn();
  const own = { pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1", focused: true };
  host.panes.push(own);
  const ui = await mount(await load(), composerProps());
  ui.ed().emit("focus");
  const before = ui.ed().focusCount;
  ui.tree();
  assert.equal(ui.ed().focusCount, before, "编辑器本来就有焦点时不重复聚焦");
  ui.ed().emit("blur");   // 切到别的 space，编辑器失焦；切回来时 pane 仍是 focused，中间没有渲染
  ui.tree();
  assert.equal(ui.ed().focusCount, before + 1);
  ui.click("pe-history");
  input(ui).emit("focus");   // 在历史搜索框里打字时不能抢焦点
  const n = ui.ed().focusCount;
  ui.tree();
  assert.equal(ui.ed().focusCount, n);
});

// ---------- Phase 3.5：署名与发布资料 ----------
const MOD_DIR = new URL("../", import.meta.url);
const read = (f) => readFileSync(new URL(f, MOD_DIR), "utf8");

test("署名和版本：文件头、发布资料和 Composer 展示一致", async () => {
  const head = read("main.js").split("*/")[0];
  const recipe = read("RECIPE.md");
  const creator = head.match(/Created by: (.+)/)?.[1].trim();
  const version = head.match(/Version: (\S+)/)?.[1];
  assert.equal(creator, "Cheng Rovio");
  assert.equal(version, "1.1.0");
  assert.match(recipe, new RegExp(`\\*\\*Created by:\\*\\* ${creator}\\s*$`, "m"));
  assert.match(recipe, new RegExp(`\\*\\*Version:\\*\\* ${version.replaceAll(".", "\\.")}\\s*$`, "m"));
  assert.match(read("CHANGELOG.md"), new RegExp(`## ${version.replaceAll(".", "\\.")}`));

  const mod = await load();
  const overlay = await mount(mod, { overlay: "ov" });
  assert.equal(overlay.has("pe-version"), false);
  await overlay.close();

  const composer = await mount(mod, composerProps());
  const [versionRow, header] = composer.tree()._kids[0]._kids;
  assert.equal(versionRow._id, "pe-version");
  assert.deepEqual(versionRow._kids, [`v${version}`]);
  assert.ok(header._kids.some((child) => child._id === "pe-target"));
});

test("发布资料里没有待填占位符和联系方式", () => {
  for (const f of readdirSync(MOD_DIR).filter((f) => /\.(js|md|json)$/.test(f))) {
    const text = read(f);
    assert.doesNotMatch(text, /<(CREATOR_NAME|MAINTAINER_NAME|REPOSITORY_URL)>|TODO|待填/, f);
    assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/, `${f} 里有邮箱`);
  }
});

test("署名不进 UI、不进发送内容", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  assert.doesNotMatch(ui.text(), /Cheng Rovio/);
  ui.ed().type("hello");
  await sendAndSettle(ui);
  assert.doesNotMatch(JSON.stringify(sends()), /Cheng Rovio/);
});

test("浮窗打开后也延迟再聚焦一次：从 Composer 切回来时 Herdr 关 pane 会把焦点挪到终端上", async () => {
  const ui = await mount(await load(), { overlay: "ov", target: composerProps().target });
  const before = ui.ed().focusCount;
  ui.ed().emit("blur");   // 关掉 Composer pane 后焦点落到了终端
  host.runTimers();
  assert.ok(ui.ed().focusCount > before);
});

// ---------- Phase 4：补充 ----------
test("有选区时按 ⌘↩：发送整段草稿，不只是选中的部分", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("line one\nline two");
  ui.ed().set_selected_range({ start: 0, end: 4 });
  await sendAndSettle(ui);
  assert.equal(sends()[0].at(-1), "line one\nline two");
});

test("0.1.11 的编辑器（没有 focus/选区/replace）：照样能打开、发送、恢复", async () => {
  host.legacyEditor = true;
  core({ send: () => ({ code: 0, stdout: '{"started":false}', stderr: "" }) });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("legacy");
  await sendAndSettle(ui);
  assert.equal(sends().length, 1);
  assert.equal(ui.ed().value(), "");
  ui.click("pe-restore");
  assert.equal(ui.ed().value(), "legacy");
});

test("草稿写不进磁盘时提示出来，内存里的草稿还在", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  host.failWrite = "disk full";
  ui.ed().type("unsaved");
  host.runTimers(); await host.settle();
  assert.match(ui.text(), /草稿没存上/);
  assert.equal(ui.ed().value(), "unsaved");
});

test("发送记录写不进磁盘：不发送（先写盘后发送）", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("must persist first");
  host.failWrite = "disk full";
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(ui.ed().value(), "must persist first");
});

test("⌘⇧E（偏好浮窗）时同一个 Agent 已经有 Composer：聚焦它，不再开第二个编辑器", async () => {
  host.files.set(SETTINGS, JSON.stringify({ mode: "window" }));
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  const mod = await load();
  await mount(mod, composerProps());
  host.runs = [];
  await mount(mod, { overlay: "ov-z" });
  assert.deepEqual(host.runs, [["pane.focus", { pane: "pc" }]]);
  assert.deepEqual(host.closed, ["ov-z"]);
});

test("同一 tab 的 Composer 属于别的 Agent 时，⌘⇧E（偏好浮窗）照常开浮窗", async () => {
  host.files.set(SETTINGS, JSON.stringify({ mode: "window" }));
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  const mod = await load();
  await mount(mod, composerProps({ target: { ...composerProps().target, address: "t7" } }));
  host.runs = [];
  const ui = await mount(mod, { overlay: "ov-z" });
  assert.deepEqual(host.runs, []);
  assert.ok(ui.ed());
});

// ---------- 最终审查后的回归测试 ----------
test("热更新：hc get 回来时旧任务的 cx 已失效，不发送、不写盘", async () => {
  let release;
  const st = core();
  const realGet = host.hc;
  host.hc = (args) => args[0] === "get" ? new Promise((r) => { release = () => r(realGet(args)); }) : realGet(args);
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("once");
  ui.send(); await host.settle();
  const before = host.files.get(FILE);
  ui.cx.dead = true;   // 热更新：不调用 close()，旧 cx 之后一用就抛错
  release(); await host.settle();
  assert.equal(sends().length, 0);
  assert.equal(host.files.get(FILE), before);
  void st;
});

test("⌘⇧E（偏好底部）时这个 tab 的 Composer 属于别的 Agent：换成当前 Agent 的，不去聚焦别人的", async () => {
  host.files.set(SETTINGS, JSON.stringify({ mode: "composer" }));
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1" });
  const mod = await load();
  await mount(mod, composerProps({ target: { ...composerProps().target, address: "t7", app: "codex" } }));
  host.runs = [];
  await mount(mod, { overlay: "ov" });
  assert.deepEqual(host.runs.map(([n, a]) => [n, a.pane, a.props?.target?.address]), [["pane.close", "pc", undefined], ["pane.split", "p1", "t6"]]);
});

test("写盘冲突且磁盘上是新版本模块写的数据：旧模块不覆盖，提示出来", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "newer", gen: Date.now() + 1e9 }));
  ui.ed().type("stale");
  host.runTimers(); await host.settle();
  assert.equal(disk().draft, "newer");
  assert.match(ui.text(), /草稿没存上/);
});

test("历史关闭后，以前存的历史仍然可以清空", async () => {
  host.files.set(SETTINGS, JSON.stringify({ history: false }));
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "", history: [{ id: "a", address: "t6", time: 1, text: "old", status: "started" }] }));
  host.files.set(T7, JSON.stringify({ v: 2, address: "t7", draft: "", history: [{ id: "b", address: "t7", time: 1, text: "old7", status: "started" }] }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-history");
  ui.click("pe-h-clear"); await host.settle();
  ui.click("pe-h-clear"); await host.settle();
  assert.deepEqual([disk().history, disk(T7).history], [[], []]);
});

test("校验途中关窗：hc send 还没调用，记为没有发送（不是待确认）", async () => {
  const realGet = core();
  void realGet;
  const inner = host.hc;
  host.hc = (args) => args[0] === "get" ? new Promise(() => {}) : inner(args);
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("never typed");
  ui.send(); await host.settle();
  await ui.close();
  assert.equal(disk().attempt.status, "failed");
});

test("hc get 返回无法解析的内容：没有发送（不是待确认）", async () => {
  const inner = core();
  void inner;
  const real = host.hc;
  host.hc = (args) => args[0] === "get" ? { code: 0, stdout: "garbage", stderr: "" } : real(args);
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("x");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
});

test("待确认那条是发给之前那个会话的（进程变了）：不许重发，引导恢复到编辑器", async () => {
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "", attempt: { id: "old", address: "t6", app: "claude-code", fp: { created: 111, pid: 222, app: "claude-code" }, prompt: "for the old session", status: "unknown", lastError: "x", createdAt: 1, updatedAt: 1 } }));
  agentT6({ pid: 999 });
  core({ pid: 999 });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-resend"); await host.settle();
  assert.equal(sends().length, 0);
  assert.match(ui.text(), /之前/);
  assert.match(ui.text(), /恢复到编辑器/);
});

test("关掉的 copy 留下永远不结束的写盘：别的 copy 照样能存草稿", async () => {
  const mod = await load();
  const a = await mount(mod, { overlay: "ov" });
  host.hangWrites = 1;
  a.ed().type("from a");
  host.runTimers(); await host.settle();
  a.view.close(a.cx);   // A 关掉了（close 里的写盘排在卡住的那次后面，这里不等它）
  a.cx.dead = true;     // A 那次写盘永远不会回来
  focusT7();
  const b = await mount(mod, { overlay: "ov2" });
  b.ed().type("from b");
  const realNow = Date.now;
  Date.now = () => realNow() + 5000;
  try { host.runTimers(); await host.settle(); host.runTimers(); await host.settle(); } finally { Date.now = realNow; }
  assert.equal(disk(T7)?.draft, "from b");
});

test("fs.readdir 被拒（app 目录不在 home 下）：清空全部改用 ls 列目录，并告诉用户清了多少", async () => {
  historyOn();
  host.readdirFails = true;
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "", history: [{ id: "a", address: "t6", time: 1, text: "x", status: "started" }] }));
  host.files.set(T7, JSON.stringify({ v: 2, address: "t7", draft: "", history: [{ id: "b", address: "t7", time: 1, text: "y", status: "started" }] }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-history");
  ui.click("pe-h-clear"); await host.settle();
  ui.click("pe-h-clear"); await host.settle();
  assert.deepEqual([disk().history, disk(T7).history], [[], []]);
  assert.match(ui.text(), /已清空 2 个 Agent 的历史/);
});

test("连目录都列不出来：明确告诉用户没清成，不假装成功", async () => {
  historyOn();
  host.readdirFails = true;
  host.lsFails = true;
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "", history: [{ id: "a", address: "t6", time: 1, text: "x", status: "started" }] }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-history");
  ui.click("pe-h-clear"); await host.settle();
  ui.click("pe-h-clear"); await host.settle();
  assert.match(ui.text(), /没能列出/);
});

// ---------- v0.3.0：导入终端输入框里打了一半的 Prompt，发送前清空它 ----------
const fixture = (n) => readFileSync(new URL(`./fixtures/claude-${n}.txt`, import.meta.url), "utf8");
const words = Array.from({ length: 30 }, (_, i) => `word${String(i).padStart(3, "0")}`).join(" ");
const codexWords = Array.from({ length: 30 }, (_, i) => `word${String(i).padStart(2, "0")}x`).join(" ");   // 实测截屏里的那串
const cjkLine = "这是一段很长的中文测试文本用来观察终端里的自动折行行为".repeat(3);

test("claudeInput：真实截屏逐个解析", async () => {
  const { claudeInput } = await load();
  for (const [name, text, extra] of [
    ["empty", "", {}],
    ["single", "fix the login bug", {}],
    ["multi", "fix the login bug\nsecond line here", {}],
    ["indent", `fix the login bug\nsecond line here\n${words}\n\n    indented code();`, {}],
    ["collapsed", "before paste after paste", { collapsed: true }],
    ["cjk", "short pasted 中文测试 line\nsecond pasted line", {}],
    ["cjkwrap", cjkLine, {}],
    ["working", "queued while working", {}],
    ["bashmode", "!ls -la", {}],
    ["remote", "remote half prompt", {}],
    ["named", "fix the login bug", {}],   // 起过名字的会话：上面那条线右边带会话名
  ]) {
    const r = claudeInput(fixture(name));
    assert.ok(r, name);
    assert.equal(r.text, text, name);
    assert.equal(r.collapsed, extra.collapsed ?? false, name);
    assert.ok(r.lines >= 1, name);
  }
});

test("claudeInput：认不出输入框时返回 null", async () => {
  const { claudeInput } = await load();
  assert.equal(claudeInput("just some shell output\n$ "), null);
  assert.equal(claudeInput(fixture("empty").replace(/^─+$/m, "")), null);          // 只剩一条线
  assert.equal(claudeInput(fixture("single").replace("❯ ", "> ")), null);       // 首行前缀不对
  assert.equal(claudeInput(""), null);
});

test("打开时编辑器是空的：把终端输入框里那段导入，提示发送时会清掉，可以撤销导入", async () => {
  core({ box: "half typed\nsecond" });
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ui.ed().value(), "half typed\nsecond");
  assert.match(ui.text(), /已从终端输入框导入/);
  ui.click("pe-import-undo");
  assert.equal(ui.ed().value(), "");
  assert.equal(ui.has("pe-import"), false);
});

test("打开时编辑器已有草稿、终端里也有一段：弹卡片，三个选项", async () => {
  for (const [btn, want] of [["pe-import-append", "my draft\n\nfrom terminal"], ["pe-import-replace", "from terminal"], ["pe-import-dismiss", "my draft"]]) {
    host.reset(); agentT6(); core({ box: "from terminal" });
    host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "my draft" }));
    const ui = await mount(await load(), { overlay: "ov" });
    assert.equal(ui.ed().value(), "my draft", "选之前不改草稿");
    assert.match(ui.text(), /终端输入框里还有/);
    assert.match(ui.text(), /from terminal/);
    ui.click(btn);
    assert.equal(ui.ed().value(), want, btn);
    assert.equal(ui.has("pe-import"), false, btn);
  }
});

test("终端里那段和草稿一样：什么都不做", async () => {
  core({ box: "same text" });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "same text" }));
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ui.has("pe-import"), false);
});

test("读屏回来之前用户已经开始打字：不覆盖，改成弹卡片", async () => {
  let release;
  const st = core({ box: "from terminal" });
  const inner = host.hc;
  host.hc = (args) => args[0] === "read" ? new Promise((r) => { release = () => r(inner(args)); }) : inner(args);
  const mod = await load();
  host.props = { overlay: "ov" };
  const cx = makeCx(); host.eventCx = cx;
  const view = new mod.default(); view.init(host.props, cx);
  await host.settle();
  host.editors.at(-1).type("typing fast");
  release(); await host.settle();
  assert.equal(host.editors.at(-1).value(), "typing fast");
  let card = false; walk(view.render(cx), (e) => { if (e._id === "pe-import") card = true; });
  assert.ok(card);
  void st;
});

test("切换模式和热更新时不再导入", async () => {
  const st = core({ box: "from terminal" });
  // 屏幕照样读（标题栏要显示模式），只是不导入
  const a = await mount(await load(), composerProps({ fromSwitch: true }));
  assert.equal(a.ed().value(), "");
  assert.equal(a.has("pe-import"), false);
  sessionStorage.setItem("target", JSON.stringify(composerProps().target));   // 热更新留下的目标
  const b = await mount(await load(), { overlay: "ov" });
  assert.equal(b.ed().value(), "");
  assert.equal(b.has("pe-import"), false);
  void st;
});

test("输入框里有折叠的粘贴：导入时说明那部分取不出来", async () => {
  core({ box: "before [Pasted text #1 +309 lines] after" });
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ui.ed().value(), "before after");
  assert.match(ui.text(), /折叠的粘贴内容取不出来/);
});

test("不认识的 Agent：不读屏、不按键，底部提醒终端里没发完的字会被一起提交", async () => {
  agentT6({ app: "opencode" });
  const st = core({ status: { app: "opencode", state: "idle" }, box: "x" });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("to opencode");
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "send"]);
  assert.match(ui.text(), /一起提交/);
  void st;
});

test("发送：先清空终端输入框再发，只发编辑器里的内容，只按 ctrl+u / ctrl+k", async () => {
  const st = core({ box: "old half\nline two" });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "editor prompt" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "keys", "read", "get", "send"]);   // 清空花了几秒，发之前再核对一次
  assert.deepEqual([...new Set(st.keysPressed)].sort(), ["ctrl+k", "ctrl+u"]);
  assert.equal(sends()[0].at(-1), "editor prompt");
  assert.equal(disk().attempt.status, "started");
  assert.match(ui.text(), /原来的内容已清掉/);
  assert.doesNotMatch(ui.text(), /Ctrl\+Y/);   // 实测 Ctrl+Y 只能找回最后删掉的一段，不能这么承诺
});

test("发送：输入框本来就是空的，不按键", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("hello");
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "send"]);
  assert.doesNotMatch(ui.text(), /原来的内容已清掉/);
});

test("发送：终端输入框清不干净（每轮都删掉一点但删不完），不发送，记为没有发送，草稿保留", async () => {
  core({ box: "stubborn", stuck: true });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "keep me" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
  assert.match(ui.text(), /没能清空/);
  assert.equal(ui.ed().value(), "keep me");
});

test("发送：hc keys 出错或读屏出错，不发送，记为没有发送", async () => {
  for (const opts of [
    { box: "x", keys: () => ({ code: 1, stdout: "", stderr: '{"error":{"kind":"unavailable","message":"line down"}}' }) },
    { box: "x", keys: () => { throw new Error("`herdr.hc`: hc took longer than 30 s and was stopped"); } },
  ]) {
    host.reset(); agentT6(); core(opts);
    host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "d" }));
    const ui = await mount(await load(), { overlay: "ov" });
    ui.click("pe-import-dismiss");
    await sendAndSettle(ui);
    assert.equal(sends().length, 0);
    assert.equal(disk().attempt.status, "failed");
  }
  host.reset(); agentT6();
  let n = 0;
  core({ read: () => (++n === 1 ? { code: 0, stdout: JSON.stringify({ text: screen("") }), stderr: "" } : { code: 1, stdout: "", stderr: '{"error":{"kind":"unavailable","message":"gone"}}' }) });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("d");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
});

test("发送：认不出终端输入框（被弹窗挡住、输入太长顶出屏幕）时不按键，照 v0.2 发送", async () => {
  core({ read: () => ({ code: 0, stdout: JSON.stringify({ text: "no box here" }), stderr: "" }) });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("fallback");
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "send"]);
});

test("发送：清空途中关窗，不发送", async () => {
  let release;
  const st = core({ box: "x" });
  const inner = host.hc;
  host.hc = (args) => args[0] === "keys" ? new Promise((r) => { release = () => r(inner(args)); }) : inner(args);
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "d" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  ui.send(); await host.settle();
  await ui.close();
  release(); await host.settle();
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
  void st;
});

// ---------- v0.3.0 审查后补的 ----------
const BAD_SEND = '{"error":{"kind":"status_mismatch","message":"t6 is working, not idle","hint":"nothing was typed"}}';

test("以 ! 开头的 Prompt 不发送：Claude Code 会把它当 shell 命令直接执行（实测）", async () => {
  for (const app of ["claude-code", "codex"]) {
    host.reset(); agentT6({ app }); core({ status: { app, state: "idle" } });
    const ui = await mount(await load(), { overlay: "ov" });
    ui.ed().type("!rm -rf build");
    host.hcCalls.length = 0;
    await sendAndSettle(ui);
    assert.deepEqual(host.hcCalls, [], app);
    assert.match(ui.text(), /shell 命令/, app);
    assert.equal(ui.ed().value(), "!rm -rf build", app);
  }
});

test("发送：终端里的 Claude Code 在 shell 模式（!），一个键都不按，不发送", async () => {
  const st = core({ read: () => ({ code: 0, stdout: JSON.stringify({ text: fixture("bashmode") }), stderr: "" }) });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "normal prompt" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.view.imported = null;
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.deepEqual(st.keysPressed, []);
  assert.equal(disk().attempt.status, "failed");
  assert.match(ui.text(), /shell 模式/);
});

test("发送：清空之后再核对一次 Agent，--if 用新状态；这时 Agent 不在了就不发，并说明终端已经清掉", async () => {
  let st = core({ box: "old" });
  st.keys = () => { st.box = ""; st.status = { app: "claude-code", state: "working" }; return { code: 0, stdout: "{}", stderr: "" }; };
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "p" }));
  let ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  await sendAndSettle(ui);
  assert.deepEqual(sends()[0].slice(2, 4), ["--if", "working"]);

  host.reset(); agentT6();
  st = core({ box: "old" });
  st.keys = () => { st.box = ""; st.status = null; return { code: 0, stdout: "{}", stderr: "" }; };
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "p" }));
  ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
  assert.match(ui.text(), /没有发送：[\s\S]*原来的内容已清掉/);
});

test("输入框里只有折叠的粘贴、或者除了折叠粘贴和草稿一样：也要提示发送时会被清掉", async () => {
  core({ box: "[Pasted text #1 +309 lines]" });
  let ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ui.ed().value(), "");
  assert.match(ui.text(), /折叠的粘贴/);

  host.reset(); agentT6(); core({ box: "same [Pasted text #2 +3 lines]" });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "same" }));
  ui = await mount(await load(), { overlay: "ov" });
  assert.match(ui.text(), /折叠的粘贴/);
});

test("导入后又改过编辑器：不再给「撤销导入」，免得把后来写的也抹掉", async () => {
  core({ box: "half" });
  const ui = await mount(await load(), { overlay: "ov" });
  assert.ok(ui.has("pe-import-undo"));
  ui.ed().type(" and more");
  assert.equal(ui.has("pe-import-undo"), false);
  assert.ok(ui.has("pe-import-dismiss"));
});

test("清空了终端但没发出去：导入卡片留着，终端里那段还能追加回来", async () => {
  core({ box: "from terminal", send: () => ({ code: 1, stdout: "", stderr: BAD_SEND }) });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "my draft" }));
  const ui = await mount(await load(), { overlay: "ov" });
  await sendAndSettle(ui);
  assert.equal(disk().attempt.status, "failed");
  ui.click("pe-import-append");
  assert.equal(ui.ed().value(), "my draft\n\nfrom terminal");
});

test("Composer 关掉再开：重新从终端输入框导入", async () => {
  core({ box: "from terminal" });
  const a = await mount(await load(), composerProps());
  await a.close();
  host.hcCalls.length = 0;
  await mount(await load(), composerProps());
  assert.equal(host.hcCalls.filter((x) => x[0] === "read").length, 1);
});

// ---------- v0.4.0：模板、占位符跳转、Shift+Tab 切换 Claude Code 模式 ----------
const NEXT = "prompt_editor::NextField", CYCLE = "prompt_editor::CycleMode", TPL = "prompt_editor::Templates";
const byId = (ui, id) => { let hit = null; walk(ui.tree(), (e) => { if (!hit && e._id === id) hit = e; }); return hit; };
const ctxOf = (ui) => byId(ui, "pe-body")._p.key_context;
function act(ui, name) {
  let hit = null;
  walk(ui.tree(), (e) => { if (!hit && e._act?.[name]) hit = e; });
  assert.ok(hit, `没有 ${name} 的 on_action`);
  hit._act[name]({ action: name }, ui.cx);
}
const tkey = (ui, k) => byId(ui, "pe-tpanel")._on.on_key_down({ keystroke: k, key: k }, ui.cx);
const selected = (ed) => ed.value().slice(ed.selected_range().start, ed.selected_range().end);
const withTemplates = (...list) => host.files.set(SETTINGS, JSON.stringify({ history: false, templates: list.map(([id, name, text]) => ({ id, name, text, time: 1 })) }));

test("fields / nextField：找出 {{…}}，往后跳，到头绕回第一个", async () => {
  const { fields, nextField } = await load();
  const t = "修 {{文件}} 里的 {{}}，跑 {{命令}}\n{{跨\n行}} 😀{{x}}";
  const f = fields(t);
  assert.deepEqual(f.map((x) => t.slice(x.start, x.end)), ["{{文件}}", "{{}}", "{{命令}}", "{{x}}"]);   // 跨行的不算
  assert.deepEqual(nextField(t, { start: 0, end: 0 }), f[0]);
  assert.deepEqual(nextField(t, f[0]), f[1]);                                     // 选中一个时跳到下一个
  assert.deepEqual(nextField(t, { start: f[1].start, end: f[1].start }), f[1]);   // 光标正好在开头：选中它
  assert.deepEqual(nextField(t, f[3]), f[0]);                                     // 最后一个之后绕回
  assert.equal(nextField("没有占位符", { start: 0, end: 0 }), null);
});

test("claudeMode：从真实截屏读出 Claude Code 当前的权限模式", async () => {
  const { claudeMode } = await load();
  for (const [n, want] of [["auto", "⏵⏵ auto mode"], ["manual", "⏸ manual mode"], ["accept", "⏵⏵ accept edits"], ["plan", "⏸ plan mode"], ["working", "⏸ manual mode"]]) {
    assert.equal(claudeMode(fixture(`mode-${n}`)), want, n);
  }
  const noLine = fixture("single").replace(/\n {2}⏵⏵ auto mode on[^\n]*/, "");
  assert.equal(claudeMode(noLine), null);                                        // 看不到模式行就是不知道，不猜 default
  assert.equal(claudeMode(noLine.replace("fix the login bug", "turn auto mode on (shift+tab to cycle)")), null);   // 输入框里的字不算
  assert.equal(claudeMode(fixture("bashmode")), null);                            // shell 模式下状态行换成了 "! for shell mode"
  assert.equal(claudeMode("没有输入框"), null);
});

test("新按键：Tab 只在有占位符时生效，Shift+Tab 只对认识模式的 Agent，⌘T 在整个编辑器里", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  const ctx = (a) => host.bindings.filter((b) => b.action === a).map((b) => [b.keystroke, b.context]).sort();
  assert.deepEqual(ctx(NEXT), [["tab", "pe_fields > Input"]]);
  assert.deepEqual(ctx(CYCLE), [["shift-tab", "pe_mode > Input"]]);
  assert.deepEqual(ctx(TPL), [["cmd-t", "PromptEditor"], ["ctrl-t", "PromptEditor"]]);
  assert.equal(ctxOf(ui), "PeBody pe_mode");
  ui.ed().type("修 {{文件}}");
  assert.equal(ctxOf(ui), "PeBody pe_fields pe_mode");
});

test("不认识的 Agent 不带 pe_mode（Shift+Tab 留给编辑器反缩进）；0.1.11 不带 pe_fields（Tab 照常缩进）", async () => {
  agentT6({ app: "opencode" });
  core({ status: { app: "opencode", state: "idle" } });
  let ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("{{x}}");
  assert.equal(ctxOf(ui), "PeBody pe_fields");
  host.reset(); agentT6(); core(); host.legacyEditor = true;
  ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("{{x}}");
  assert.equal(ctxOf(ui), "PeBody pe_mode");
});

test("存模板：带名字、名字留空取第一行、同名覆盖、空内容拒绝；存在 _settings.json，换个 copy 也能用", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-templates");
  ui.ed().type("帮我修 {{文件}}\n跑 {{命令}}");
  ui.view.tplName.type("修 bug");
  ui.click("pe-t-save");
  assert.match(ui.text(), /已存为模板「修 bug」/);
  assert.equal(ui.view.tplName.value(), "");
  ui.ed().set_selected_range({ start: 0, end: ui.ed().value().length });
  ui.ed().type("第二个模板\n内容");
  ui.click("pe-t-save");
  ui.ed().set_selected_range({ start: 0, end: ui.ed().value().length });
  ui.ed().type("修 {{文件}}，新版");
  ui.view.tplName.type("修 bug");
  ui.click("pe-t-save");
  assert.match(ui.text(), /已更新模板「修 bug」/);
  ui.ed().set_selected_range({ start: 0, end: ui.ed().value().length });
  ui.ed().type("  ");
  ui.click("pe-t-save");
  assert.match(ui.text(), /编辑器是空的/);
  await host.settle();
  assert.deepEqual(disk(SETTINGS).templates.map((t) => [t.name, t.text]), [["第二个模板", "第二个模板\n内容"], ["修 bug", "修 {{文件}}，新版"]]);
  const other = await mount(await load(), composerProps());
  other.click("pe-templates");
  assert.match(other.text(), /第二个模板/);
});

test("插入模板：空编辑器整段换成模板并选中第一个占位符；Tab 往后跳，填完后 Tab 交还给编辑器", async () => {
  withTemplates(["a", "修 bug", "修 {{文件}}，跑 {{命令}}"]);
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-templates");
  ui.click("pe-t-insert-a");
  const ed = ui.ed();
  assert.equal(ed.value(), "修 {{文件}}，跑 {{命令}}");
  assert.equal(selected(ed), "{{文件}}");
  assert.equal(ui.has("pe-tpanel"), false);
  ed.type("main.js");
  act(ui, NEXT);
  assert.equal(selected(ed), "{{命令}}");
  ed.type("npm test");
  assert.equal(ed.value(), "修 main.js，跑 npm test");
  assert.equal(ctxOf(ui), "PeBody pe_mode");
});

test("Tab：最后一个之后绕回第一个；输入法组词中不跳", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  const ed = ui.ed();
  ed.type("{{a}} 和 {{b}}");
  ed.set_selected_range({ start: 0, end: 0 });
  act(ui, NEXT); assert.equal(selected(ed), "{{a}}");
  act(ui, NEXT); assert.equal(selected(ed), "{{b}}");
  act(ui, NEXT); assert.equal(selected(ed), "{{a}}");
  ed.compose("ni");
  const before = ed.selected_range();
  act(ui, NEXT);
  assert.deepEqual(ed.selected_range(), before);
});

test("插入模板：编辑器有内容时插在光标处；没有占位符时光标放在插入部分末尾；0.1.11 上追加到末尾", async () => {
  withTemplates(["a", "带占位", "X {{a}} Y"], ["b", "纯文本", "纯文本"]);
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "前面\n后面" }));
  let ui = await mount(await load(), { overlay: "ov" });
  ui.ed().set_selected_range({ start: 3, end: 3 });
  ui.click("pe-templates"); ui.click("pe-t-insert-a");
  assert.equal(ui.ed().value(), "前面\nX {{a}} Y后面");
  assert.deepEqual(ui.ed().selected_range(), { start: 5, end: 10 });
  ui.ed().set_selected_range({ start: 0, end: 0 });
  ui.click("pe-templates"); ui.click("pe-t-insert-b");
  assert.equal(ui.ed().value(), "纯文本前面\nX {{a}} Y后面");
  assert.deepEqual(ui.ed().selected_range(), { start: 3, end: 3 });
  host.reset(); agentT6(); core(); host.legacyEditor = true;
  withTemplates(["b", "纯文本", "纯文本"]);
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "已有" }));
  ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-templates"); ui.click("pe-t-insert-b");
  assert.equal(ui.ed().value(), "已有\n\n纯文本");
});

test("发送：还有 {{…}} 没填时先提醒，紧接着再按一次才发；改过内容就重新提醒", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("修 {{文件}}");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.match(ui.text(), /还有 1 处 \{\{…\}\} 没填/);
  ui.ed().type(" x");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  await sendAndSettle(ui);
  assert.deepEqual(sends().map((a) => a.at(-1)), ["修 {{文件}} x"]);
});

test("⌘T：打开模板面板并聚焦搜索框，打字过滤，↑↓ 选，Enter 插入；Esc 只收起面板", async () => {
  withTemplates(["a", "修 bug", "修 {{文件}}"], ["b", "代码 review", "review {{范围}}"], ["c", "写测试", "给 {{函数}} 写测试"]);
  const ui = await mount(await load(), { overlay: "ov" });
  act(ui, TPL);
  assert.ok(ui.has("pe-tpanel"));
  assert.ok(ui.view.tplSearch.focusCount > 0);
  ui.view.tplSearch.type("测试");                      // 名字和内容都搜
  assert.match(ui.text(), /写测试/);
  assert.doesNotMatch(ui.text(), /代码 review/);
  ui.view.tplSearch.set_selected_range({ start: 0, end: 2 });
  ui.view.tplSearch.type("");
  tkey(ui, "down"); tkey(ui, "down"); tkey(ui, "down"); tkey(ui, "up");
  ui.view.tplSearch.emit("submit");
  assert.equal(ui.ed().value(), "review {{范围}}");
  act(ui, TPL);
  assert.ok(ui.has("pe-tpanel"));
  ui.key("escape"); await host.settle();
  assert.equal(ui.has("pe-tpanel"), false);
  assert.deepEqual(host.closed, []);
  act(ui, TPL); act(ui, TPL);                          // 再按一次 ⌘T 收起
  assert.equal(ui.has("pe-tpanel"), false);
});

test("删除模板要点两次；清空全部历史不动模板", async () => {
  withTemplates(["a", "修 bug", "修 {{文件}}"]);
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-templates");
  ui.click("pe-t-del-a");
  assert.match(ui.text(), /再点一次删除/);
  assert.ok(ui.has("pe-t-insert-a"));
  ui.click("pe-t-del-a"); await host.settle();
  assert.equal(ui.has("pe-t-insert-a"), false);
  assert.deepEqual(disk(SETTINGS).templates, []);
  withTemplates(["b", "留着", "x"]);
  const ui2 = await mount(await load(), { overlay: "ov" });
  ui2.click("pe-history");
  ui2.click("pe-h-clear"); await host.settle();
  ui2.click("pe-h-clear"); await host.settle();
  assert.equal(disk(SETTINGS).templates.length, 1);
});

test("打开时只读一次屏：标题栏显示 Claude Code 当前模式，导入也用这一份", async () => {
  core({ box: "half", mode: 3 });
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(host.hcCalls.filter((a) => a[0] === "read").length, 1);
  assert.match(ui.text(), /⏸ plan mode/);
  assert.equal(ui.ed().value(), "half");
});

test("Shift+Tab：核对 Agent → 读屏 → 按 shift+tab → 再读屏，标题栏换成新模式，草稿不动", async () => {
  const st = core();
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("draft");
  host.hcCalls.length = 0;
  act(ui, CYCLE); await host.settle();
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "keys", "read"]);
  assert.deepEqual(st.keysPressed, ["shift+tab"]);
  assert.match(ui.text(), /⏸ manual mode/);
  assert.equal(ui.ed().value(), "draft");
  assert.equal(sends().length, 0);
});

test("Shift+Tab：切换途中又按了两次，这一轮完了一次补按两下", async () => {
  let release = null;
  core();
  const inner = host.hc;
  host.hc = (args) => (args[0] === "keys" && !release ? new Promise((r) => { release = () => r(inner(args)); }) : inner(args));
  const ui = await mount(await load(), { overlay: "ov" });
  act(ui, CYCLE); await host.settle();
  assert.match(ui.text(), /切换中/);
  act(ui, CYCLE); act(ui, CYCLE);
  release(); await host.settle();
  assert.deepEqual(host.hcCalls.filter((a) => a[0] === "keys").map((a) => a.slice(4)), [["shift+tab"], ["shift+tab", "shift+tab"]]);
  assert.match(ui.text(), /⏸ plan mode/);
});

test("Shift+Tab：Agent 在等确认、屏幕上不是输入框、Agent 重启过、正在发送时，都不按键", async () => {
  const menu = { code: 0, stdout: JSON.stringify({ text: "Select model\n❯ 1. Opus\n  2. Sonnet" }), stderr: "" };
  for (const [opts, want] of [
    [{ status: { app: "claude-code", state: "blocked", msg: "permission" } }, /等你处理/],
    [{ read: () => menu }, /不是平常的输入框/],
    [{ pid: 999 }, /重启过.*没有切换模式/],
  ]) {
    host.reset(); agentT6();
    const st = core(opts);
    const ui = await mount(await load(), { overlay: "ov" });
    act(ui, CYCLE); await host.settle();
    assert.deepEqual(st.keysPressed, [], String(want));
    assert.match(ui.text(), want);
  }
  host.reset(); agentT6();
  const st = core({ send: () => new Promise(() => {}) });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("p");
  ui.send(); await host.settle();
  act(ui, CYCLE); await host.settle();
  assert.deepEqual(st.keysPressed, []);
  assert.match(ui.text(), /正在发送/);
});

test("Shift+Tab：切换途中关窗，不再按键", async () => {
  let release;
  const st = core();
  const inner = host.hc;
  const ui = await mount(await load(), { overlay: "ov" });
  host.hc = (args) => (args[0] === "get" ? new Promise((r) => { release = () => r(inner(args)); }) : inner(args));
  act(ui, CYCLE); await host.settle();
  await ui.close();
  release(); await host.settle();
  assert.deepEqual(st.keysPressed, []);
});

test("Composer：历史或模板面板开着时，render 不把键盘抢回编辑器（focus 事件在 0.1.16 上不触发，靠不住）", async () => {
  host.panes.push({ pane: "pc", terminal: null, mod: "prompt-editor", tab: "tb1", focused: true });
  host.noFocusEvents = true;
  for (const id of ["pe-history", "pe-templates"]) {
    const ui = await mount(await load(), composerProps());
    ui.click(id);
    const n = ui.ed().focusCount;
    ui.tree(); ui.tree();
    assert.equal(ui.ed().focusCount, n, id);
    ui.click(id);                       // 收起后照旧交回编辑器
    ui.tree();
    assert.ok(ui.ed().focusCount > n, id);
    await ui.close();
  }
});

// ---------- v0.4.0 审查后补的 ----------
test("Shift+Tab：Agent 正在工作、终端在 shell 模式、看不到模式行时都不按键，标题栏不乱显示 default", async () => {
  const shot = (text) => () => ({ code: 0, stdout: JSON.stringify({ text }), stderr: "" });
  const noLine = screen("").replace(/\n {2}⏵⏵ auto mode on[^\n]*/, "");
  for (const [opts, want] of [
    [{ status: { app: "claude-code", state: "working" } }, /working 状态/],
    [{ read: shot(fixture("bashmode")) }, /不是平常的输入框/],
    [{ read: shot(noLine) }, /不是平常的输入框/],
  ]) {
    host.reset(); agentT6();
    const st = core(opts);
    const ui = await mount(await load(), { overlay: "ov" });
    act(ui, CYCLE); await host.settle();
    assert.deepEqual(st.keysPressed, [], String(want));
    assert.match(ui.text(), want);
    assert.doesNotMatch(ui.text(), /default/);
  }
});

test("切换模式途中按 ⌘↩：不发送，提示切完再发；切换照常完成", async () => {
  let release;
  const st = core();
  const inner = host.hc;
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("p");
  host.hc = (args) => (args[0] === "get" && !release ? new Promise((r) => { release = () => r(inner(args)); }) : inner(args));
  act(ui, CYCLE); await host.settle();
  ui.send(); await host.settle();
  assert.equal(sends().length, 0);
  assert.match(ui.text(), /正在切换模式/);
  release(); await host.settle();
  assert.deepEqual(st.keysPressed, ["shift+tab"]);
  assert.equal(ui.ed().value(), "p");
});

test("发送：同样带 {{…}} 的内容第二次发，也要重新提醒", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("修 {{文件}}");
  await sendAndSettle(ui); await sendAndSettle(ui);
  assert.equal(sends().length, 1);
  ui.ed().type("修 {{文件}}");
  await sendAndSettle(ui);
  assert.equal(sends().length, 1);
  assert.match(ui.text(), /还有 1 处/);
});

test("存模板：名字留空时，第一行相同也不覆盖旧模板，自动加 (2)", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-templates");
  ui.ed().type("同一行\n内容一");
  ui.click("pe-t-save");
  ui.ed().set_selected_range({ start: 0, end: ui.ed().value().length });
  ui.ed().type("同一行\n内容二");
  ui.click("pe-t-save");
  assert.match(ui.text(), /已存为模板「同一行 \(2\)」/);
  await host.settle();
  assert.deepEqual(disk(SETTINGS).templates.map((t) => [t.name, t.text]), [["同一行 (2)", "同一行\n内容二"], ["同一行", "同一行\n内容一"]]);   // 新的在前
});

// ---------- v0.5.0：Claude 的输入建议、图片 ----------
const IMGDIR = "/app/data/prompt-editor/images/";
const thumbs = (ui) => { const out = []; walk(ui.tree(), (e) => { if (e._kind === "image") out.push(e._p.path); }); return out; };
const drop = (ui, paths) => { let hit = null; walk(ui.tree(), (e) => { if (!hit && e._on.on_drop) hit = e; }); assert.ok(hit, "没有 on_drop"); return hit._on.on_drop({ paths }, ui.cx); };
const execs = (cmd) => host.execCalls.filter(([c]) => c === cmd);

test("发送：终端输入框里只有 Claude 的建议（按键删不掉），照样发送编辑器内容", async () => {
  const st = core({ suggestion: "commit this" });
  host.cursor = { row: 40, col: 2 };
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("editor prompt");
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "keys", "read", "get", "send"]);
  assert.equal(sends()[0].at(-1), "editor prompt");
  assert.equal(disk().attempt.status, "started");
  assert.doesNotMatch(ui.text(), /原来的内容已清掉/);
  void st;
});

test("发送：真打的字清掉之后 Claude 的建议又冒出来，照样发送，并说明清掉了", async () => {
  const st = core({ box: "real half", suggestion: "commit this" });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "editor prompt" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  host.cursor = { row: 40, col: 2 };   // 真打的字清掉后建议冒出来，光标回到行首
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "keys", "read", "keys", "read", "get", "send"]);
  assert.equal(sends()[0].at(-1), "editor prompt");
  assert.match(ui.text(), /原来的内容已清掉/);
  void st;
});

test("打开时：终端光标停在框首，说明那是 Claude 的建议，不导入也不弹卡片；看完光标把选区清掉", async () => {
  core({ suggestion: "commit this" });
  host.cursor = { row: 40, col: 2 };
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ui.ed().value(), "");
  assert.equal(ui.has("pe-import"), false);
  assert.deepEqual(host.runs.filter(([n]) => n.startsWith("terminal.")).map(([n]) => n), ["terminal.clear_selection", "terminal.select", "terminal.clear_selection"]);
  assert.deepEqual(host.runs.find(([n]) => n === "terminal.select")[1], { terminal: "t6", at: "cursor" });
  assert.equal(host.terminals[0].selection, null);
});

test("打开时：看不到终端光标（没有 terminal.select、或终端没显示），不自动导入，弹卡片问要不要导入", async () => {
  for (const setup of [() => { host.cursor = null; }, () => { host.commands = []; }]) {
    host.reset(); agentT6(); core({ box: "maybe typed" }); setup();
    const ui = await mount(await load(), { overlay: "ov" });
    assert.equal(ui.ed().value(), "");
    assert.match(ui.text(), /可能是 Claude 的建议/);
    ui.click("pe-import-replace");
    assert.equal(ui.ed().value(), "maybe typed");
    assert.equal(ui.has("pe-import"), false);
  }
  assert.equal(host.runs.some(([n]) => n === "terminal.select"), false);   // 没有这个命令就不调，免得 Herdr 报未知命令
});

test("打开时：终端输入框是空的就不去看光标", async () => {
  core();
  await mount(await load(), { overlay: "ov" });
  assert.equal(host.runs.some(([n]) => n.startsWith("terminal.")), false);
});

test("粘贴图片：从剪贴板读到 app 目录下的 images/，光标处插入 [图片 #1]，上方显示缩略图；关掉重开还在", async () => {
  host.clipboardImage = true;
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("看这个 ");
  ui.ed().emit("paste_other"); await host.settle();
  assert.equal(ui.ed().value(), "看这个 [图片 #1]");
  const [, args] = execs("sh")[0];
  assert.ok(args[1].includes("xclip") && args[3].startsWith(IMGDIR) && args[3].endsWith(".png"), "路径作为参数传进固定脚本");
  assert.deepEqual(thumbs(ui), [args[3].slice("/app/".length)]);   // image() 的路径相对 app 目录
  host.runTimers(); await host.settle();
  await ui.close();
  const again = await mount(await load(), { overlay: "ov" });
  assert.equal(again.ed().value(), "看这个 [图片 #1]");
  assert.equal(thumbs(again).length, 1);
});

test("粘贴图片：macOS 用 osascript；剪贴板里没有图片就提示，编辑器不变", async () => {
  host.platform = "macos";
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().emit("paste_other"); await host.settle();
  assert.equal(ui.ed().value(), "");
  assert.match(ui.text(), /剪贴板里没有/);
  const [cmd, args] = execs("osascript")[0];
  assert.equal(cmd, "osascript");
  assert.ok(args.at(-1).startsWith(IMGDIR));
  host.clipboardImage = true;
  ui.ed().emit("paste_other"); await host.settle();
  assert.equal(ui.ed().value(), "[图片 #1]");
});

test("拖入文件：只收图片，拷进 images/ 后依次插入标记", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  await drop(ui, ["/x/a.png", "/x/notes.txt", "/x/b.JPG"]); await host.settle();
  assert.equal(ui.ed().value(), "[图片 #1][图片 #2]");
  const cps = execs("cp").map(([, a]) => a);
  assert.deepEqual(cps.map((a) => a.at(-2)), ["/x/a.png", "/x/b.JPG"]);
  assert.ok(cps.every((a) => a.at(-1).startsWith(IMGDIR)));
  assert.ok(cps[1].at(-1).endsWith(".jpg"));
  await drop(ui, ["/x/notes.txt"]); await host.settle();
  assert.match(ui.text(), /只能添加/);
});

test("「添加图片」按钮：macOS 弹文件选择，多选的都插入；取消什么都不做；Linux 没有 zenity 就提示", async () => {
  host.platform = "macos";
  host.execFn = (cmd, args) => (cmd === "osascript" && args.join(" ").includes("choose file") ? { code: 0, stdout: "/p/one.png\n/p/two.webp\n", stderr: "" } : undefined);
  let ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-add-image"); await host.settle();
  assert.equal(ui.ed().value(), "[图片 #1][图片 #2]");
  assert.equal(execs("osascript")[0][2].timeout, 600000);
  host.execFn = (cmd) => (cmd === "osascript" ? { code: 1, stdout: "", stderr: "execution error: User canceled. (-128)" } : undefined);
  ui.click("pe-add-image"); await host.settle();
  assert.equal(ui.ed().value(), "[图片 #1][图片 #2]");
  assert.doesNotMatch(ui.text(), /canceled/);
  host.reset(); agentT6(); core();
  host.execFn = (cmd) => (cmd === "zenity" ? Promise.reject(new Error("zenity: not found")) : undefined);
  ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-add-image"); await host.settle();
  assert.match(ui.text(), /zenity/);
});

test("发送图片：每个登记过的标记先 hc put，再换成落地路径；没登记的 [图片 #9] 原样；成功后删掉本地副本", async () => {
  const puts = [];
  core({ put: (args) => { puts.push(args); return { code: 0, stdout: JSON.stringify({ bytes: 9, path: `/far/t6/${args.at(-1).split("/").pop()}` }), stderr: "" }; } });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "看 [图片 #1] 和 [图片 #2]，忽略 [图片 #9]，再看 [图片 #1]", images: { 1: `${IMGDIR}a.png`, 2: `${IMGDIR}b.png`, 3: `${IMGDIR}gone.png` } }));
  const ui = await mount(await load(), { overlay: "ov" });
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "put", "put", "read", "get", "send"]);   // 传图可能花了好几秒，发之前再核对一次
  assert.deepEqual(puts.map((a) => a.slice(0, 4)), [["put", "--json", "--", "t6"], ["put", "--json", "--", "t6"]]);
  assert.equal(sends()[0].at(-1), "看 /far/t6/a.png 和 /far/t6/b.png，忽略 [图片 #9]，再看 /far/t6/a.png");
  assert.equal(disk().attempt.prompt, "看 /far/t6/a.png 和 /far/t6/b.png，忽略 [图片 #9]，再看 /far/t6/a.png");
  assert.equal(ui.ed().value(), "");
  assert.deepEqual(disk().images, {});
  assert.deepEqual(execs("rm").flatMap(([, a]) => a.filter((x) => x.startsWith("/"))).sort(), [`${IMGDIR}a.png`, `${IMGDIR}b.png`, `${IMGDIR}gone.png`]);
});

test("发送图片：hc put 失败就不发送，记为没有发送，草稿和图片都留着", async () => {
  core({ put: () => ({ code: 1, stdout: "", stderr: '{"error":{"kind":"invalid_params","message":"larger than 8 MB"}}' }) });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "看 [图片 #1]", images: { 1: `${IMGDIR}a.png` } }));
  const ui = await mount(await load(), { overlay: "ov" });
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
  assert.match(ui.text(), /第 1 张图片传不过去.*8 MB/);
  assert.equal(ui.ed().value(), "看 [图片 #1]");
  assert.deepEqual(disk().images, { 1: `${IMGDIR}a.png` });
  assert.equal(execs("rm").length, 0);
});

test("0.1.11 没有 replace：图片标记追加到末尾", async () => {
  host.legacyEditor = true;
  host.clipboardImage = true;
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "已有" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().emit("paste_other"); await host.settle();
  assert.equal(ui.ed().value(), "已有 [图片 #1]");
});

// ---------- v0.5.0 审查后补的 ----------
test("claudeInput：真实的建议截屏读出来和真打的字一样（所以要靠光标区分）", async () => {
  const { claudeInput } = await load();
  assert.deepEqual(claudeInput(fixture("suggestion")), { text: "write tests for add", collapsed: false, lines: 1, shell: false });
});

test("发送：按键后框里的字没变、但终端光标不在行首（真打的字没删掉，例如 vim 模式），不发送", async () => {
  const st = core({ box: "vim normal text" });
  st.keys = () => ({ code: 0, stdout: "{}", stderr: "" });   // 按了键，字没动
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "editor prompt" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
  assert.match(ui.text(), /没能清空/);
});

test("发送：看不到终端光标时，按键后没变的字仍按建议处理，照常发送", async () => {
  core({ suggestion: "commit this" });
  host.commands = [];
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  ui.ed().type("editor prompt");
  await sendAndSettle(ui);
  assert.equal(sends()[0].at(-1), "editor prompt");
});

test("打开时：多行的字、光标停在某一行行首，不当成建议，弹卡片问", async () => {
  core({ box: "line one\nline two" });
  host.cursor = { row: 41, col: 2 };
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ui.ed().value(), "");
  assert.match(ui.text(), /可能是 Claude 的建议/);
});

test("「导入 / 不要」卡片：卡片出来后又在编辑器里打了字，点导入是追加，不覆盖", async () => {
  core({ box: "from terminal" });
  host.cursor = null;
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("typed after card");
  ui.click("pe-import-replace");
  assert.equal(ui.ed().value(), "typed after card\n\nfrom terminal");
});

test("发送图片：图片传过去之后清空终端失败，发送记录里存的还是带标记的原文", async () => {
  core({ box: "stubborn", stuck: true });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "看 [图片 #1]", images: { 1: `${IMGDIR}a.png` } }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  await sendAndSettle(ui);
  assert.equal(disk().attempt.status, "failed");
  assert.equal(disk().attempt.prompt, "看 [图片 #1]");
});

test("发送成功后只删 images/ 目录里的副本，别的路径不碰", async () => {
  core();
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "看 [图片 #1]", images: { 1: `${IMGDIR}a.png`, 2: "/Users/me/Desktop/keep.png" } }));
  const ui = await mount(await load(), { overlay: "ov" });
  await sendAndSettle(ui);
  const removed = execs("rm").flatMap(([, a]) => a.filter((x) => x.startsWith("/")));
  assert.deepEqual(removed, [`${IMGDIR}a.png`]);
});

test("看光标时窗口被关掉（热更新）：也要把终端里的选区清掉", async () => {
  core({ box: "typed" });
  host.cursor = null;   // 选不上，会一直等
  const mod = await load();
  host.props = { overlay: "ov" };
  const cx = makeCx(); host.eventCx = cx;
  const realSleep = cx.sleep;
  let n = 0;
  cx.sleep = () => { if (++n === 2) cx.dead = true; return realSleep(); };
  const view = new mod.default(); view.init(host.props, cx);
  await host.settle();
  const names = host.runs.filter(([k]) => k.startsWith("terminal.")).map(([k]) => k);
  assert.equal(names.at(-1), "terminal.clear_selection");
  assert.equal(names.filter((k) => k === "terminal.clear_selection").length, 2);
});

test("粘贴图片时窗口已经关了：读出来的文件删掉，不留孤儿", async () => {
  host.clipboardImage = true;
  const ui = await mount(await load(), { overlay: "ov" });
  let release;
  host.execFn = (cmd) => (cmd === "sh" ? new Promise((r) => { release = () => r({ code: 0, stdout: "", stderr: "" }); }) : undefined);
  ui.ed().emit("paste_other"); await host.settle();
  await ui.close();
  host.execFn = null;
  release(); await host.settle();
  const dest = execs("sh")[0][1][3];
  assert.ok(execs("rm").some(([, a]) => a.includes(dest)));
});

// ---------- v0.5.1：剪贴板里是图片文件的路径 ----------
test("粘贴的只是本机图片文件的路径（macOS 有的截图工具这样放剪贴板）：当作粘贴了这张图", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("看这个 ");
  ui.ed().type("/private/tmp/.tempData_V2/.new_Clipboard/Clipboard_Screenshot_1796031727.png\n"); await host.settle();
  assert.equal(ui.ed().value(), "看这个 [图片 #1]\n");
  const [, args] = execs("cp")[0];
  assert.deepEqual(args.slice(0, 2), ["--", "/private/tmp/.tempData_V2/.new_Clipboard/Clipboard_Screenshot_1796031727.png"]);
  assert.ok(args[2].startsWith(IMGDIR) && args[2].endsWith(".png"));
  assert.equal(thumbs(ui).length, 1);
});

test("粘贴多行路径、file:// 地址、带引号或转义空格的路径：每张都变成图片", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("file:///Users/me/Desktop/Screen%20Shot%201.png\n'/Users/me/a b.JPG'\n/Users/me/c\\ d.webp"); await host.settle();
  assert.equal(ui.ed().value(), "[图片 #1] [图片 #2] [图片 #3]");
  assert.deepEqual(execs("cp").map(([, a]) => a[1]), ["/Users/me/Desktop/Screen Shot 1.png", "/Users/me/a b.JPG", "/Users/me/c d.webp"]);
});

test("这台电脑上没有这个文件（例如远程机器上的路径）：原样留着当文字，不提示", async () => {
  host.execFn = (cmd) => (cmd === "cp" ? { code: 1, stdout: "", stderr: "No such file or directory" } : undefined);
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("/home/me/remote.png"); await host.settle();
  assert.equal(ui.ed().value(), "/home/me/remote.png");
  assert.doesNotMatch(ui.text(), /拷不过来/);
});

test("不转换的情况：一个字一个字打出来的路径、句子里夹着的路径、不是图片的路径", async () => {
  const ui = await mount(await load(), { overlay: "ov" });
  for (const ch of "/x/typed.png") ui.ed().type(ch);
  ui.ed().type(" 看 /x/in-sentence.png 这张");
  ui.ed().type("\n/x/notes.txt");
  ui.ed().type("\nScreenshot 1.png");            // Finder 里复制文件，贴进来的只有文件名
  ui.ed().type("\n/x/a.png\n说明文字"); await host.settle();   // 路径和别的字混在一起
  assert.equal(ui.ed().value(), "/x/typed.png 看 /x/in-sentence.png 这张\n/x/notes.txt\nScreenshot 1.png\n/x/a.png\n说明文字");
  assert.equal(execs("cp").length, 0);
});

// ---------- v0.5.2：plan 审批框、提问框里选中可打字的那一项时也能发 ----------
const PLAN = { app: "claude-code", state: "blocked", kind: "permission", msg: "approve plan" };
const ASK = { app: "claude-code", state: "blocked", kind: "question", msg: "answer: Pick a color? (Red · Blue)" };
// 屏幕显示 st.dialog 这个截屏；按 ctrl+u 清掉打的字，换成 st.cleared 那个截屏
function dialog(status, name, cleared) {
  const st = core({ status, dialog: name });
  st.read = () => ({ code: 0, stdout: JSON.stringify({ text: fixture(st.dialog) }), stderr: "" });
  st.keys = (args) => { if (args.includes("ctrl+u") && cleared) st.dialog = cleared; return { code: 0, stdout: "{}", stderr: "" }; };
  return st;
}

test("claudeTypeOption：真实截屏里认出选中的可打字项", async () => {
  const { claudeTypeOption, claudeInput } = await load();
  for (const [name, want] of [
    ["plan-yes", null], ["plan-empty", { empty: true, lines: 1 }], ["plan-typed", { empty: false, lines: 1 }],
    ["ask-yes", null], ["ask-chat", null], ["ask-empty", { empty: true, lines: 1 }], ["ask-typed", { empty: false, lines: 1 }], ["ask-long", { empty: false, lines: 2 }],
    ["single", null], ["empty", null],
  ]) assert.deepEqual(claudeTypeOption(fixture(name)), want, name);
  for (const name of ["plan-yes", "plan-empty", "plan-typed", "ask-yes", "ask-typed", "ask-long"]) assert.equal(claudeInput(fixture(name)), null, name);   // 对话框不会被当成输入框去清空
});

for (const [name, status, screen] of [["plan 审批框", PLAN, "plan-empty"], ["提问框", ASK, "ask-empty"]]) {
  test(`${name}里选中了可打字的那一项：用 --force 发送，不按键`, async () => {
    const st = dialog(status, screen);
    const ui = await mount(await load(), { overlay: "ov" });
    ui.ed().type("第一行\n第二行");
    host.hcCalls.length = 0;
    await sendAndSettle(ui);
    assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "get", "read", "send"]);   // 发之前再核对一次，用户可能在终端里换了选项
    assert.deepEqual(sends(), [["send", "--json", "--force", "--", "t6", "第一行\n第二行"]]);
    assert.deepEqual(st.keysPressed, []);
    assert.equal(disk().attempt.status, "started");
  });
}

test("可打字的那一项里已经有字：先清掉再发", async () => {
  const st = dialog(PLAN, "plan-typed", "plan-empty");
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("改一下");
  await sendAndSettle(ui);
  assert.deepEqual([...new Set(st.keysPressed)].sort(), ["ctrl+k", "ctrl+u"]);
  assert.deepEqual(sends(), [["send", "--json", "--force", "--", "t6", "改一下"]]);
  assert.match(ui.text(), /原来的内容已清掉/);
});

test("可打字的那一项清不掉：不发送，草稿保留", async () => {
  dialog(ASK, "ask-typed");
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("keep me");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(disk().attempt.status, "failed");
  assert.equal(ui.ed().value(), "keep me");
  assert.match(ui.text(), /没能清空/);
});

for (const [name, status, screen] of [["plan 审批框选中 Yes", PLAN, "plan-yes"], ["提问框选中 Chat about this", ASK, "ask-chat"], ["提问框选中普通选项", ASK, "ask-yes"]]) {
  test(`${name}：不发送，不按键，提示先在终端里选到可打字的那一项`, async () => {
    const st = dialog(status, screen);
    const ui = await mount(await load(), { overlay: "ov" });
    ui.ed().type("keep me");
    await sendAndSettle(ui);
    assert.equal(sends().length, 0);
    assert.deepEqual(st.keysPressed, []);
    assert.equal(ui.ed().value(), "keep me");
    assert.match(ui.text(), /选到/);
  });
}

test("别的 blocked（权限确认）就算屏幕上像可打字项也不发", async () => {
  dialog({ app: "claude-code", state: "blocked", kind: "permission", msg: "approve Bash" }, "plan-empty");
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("keep me");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.match(ui.text(), /等你处理/);
});

// ---------- Codex（v0.172.0，实测见 compatibility.md） ----------
const codexFixture = (n) => readFileSync(new URL(`./fixtures/codex-${n}.txt`, import.meta.url), "utf8");
const CODEX_FOOT = ["  GPT-6.2-Sol default · ~/agent-home", "  ← for agents · ? for shortcuts"];
// 按真实的 Codex 屏幕造一份：输入框在最下面，上面留几行历史；Plan 模式和底部提示行的位置同实测
function codexScreen(box, { plan = false, hint = true } = {}) {
  const rows = box ? box.split("\n").map((l, i) => (i === 0 ? `› ${l}` : l === "" ? "" : `  ${l}`)) : ["› Ask Codex to do anything"];
  const foot = [...CODEX_FOOT];
  if (plan) foot[1] += `${" ".repeat(60)}Plan mode (shift+tab to cycle)`;
  if (!hint) foot[1] = `${" ".repeat(199)}`;   // 打了字、工作中：提示行只剩右侧的状态，看不到 "? for shortcuts"
  return [...Array(10).fill(""), "• Ran ls", "", ...rows, "", ...foot].join("\n");
}
// 打开 Codex 终端的编辑器；st 里的 box 用 codexScreen 画
function codexCore(opts = {}) {
  agentT6({ app: "codex" });
  const st = core({ status: { app: "codex", state: "idle" }, ...opts });
  st.read = () => ({ code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text: codexScreen(st.box ?? "", st.plan ? { plan: true } : { hint: st.box ? false : true }) }), stderr: "" });
  return st;
}

test("codexInput：真实截屏逐个解析", async () => {
  const { codexInput } = await load();
  for (const [name, text, extra] of [
    ["empty", "", {}],                                   // 占位文字当空框
    ["single", "hello world", {}],
    ["multi", "hello world\nsecond line\n\n    indented", {}],
    ["wrap", codexWords, {}],                            // 软折行接回去
  ]) {
    const r = codexInput(codexFixture(name));
    assert.ok(r, name);
    assert.equal(r.text, text, name);
    assert.equal(r.collapsed, extra.collapsed ?? false, name);
    assert.equal(r.shell, false, name);
    assert.ok(r.lines >= 1, name);
  }
  assert.ok(codexInput(codexFixture("plan")).text.startsWith("aaaa"));
});

test("codexInput：认不出输入框时返回 null（审批框、提问框、没有提示行）", async () => {
  const { codexInput } = await load();
  assert.equal(codexInput(codexFixture("dialog")), null);
  assert.equal(codexInput(codexFixture("question")), null);
  assert.equal(codexInput("just some output\n$ "), null);
  assert.equal(codexInput(""), null);
  assert.equal(codexInput(codexScreen("hello", { hint: false }))?.text, "hello");   // 输入框照样认得，只是看不到模式
});

test("codexMode：Plan 模式随时看得到；普通模式只有空框时看得到，打字后不知道", async () => {
  const { codexMode } = await load();
  assert.equal(codexMode(codexScreen("")), "default");
  assert.equal(codexMode(codexFixture("empty")), "⏸ plan mode");   // 截图时 Codex 刚好在 Plan 模式
  assert.equal(codexMode(codexFixture("plan")), "⏸ plan mode");
  assert.equal(codexMode(codexFixture("single")), null);
  assert.equal(codexMode(codexScreen("hello", { plan: true })), "⏸ plan mode");
  assert.equal(codexMode("没有输入框"), null);
});

test("Codex：打开时把终端输入框里打了一半的字导入，占位文字不导入，也不去看光标", async () => {
  codexCore({ box: "half typed\nsecond" });
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ui.ed().value(), "half typed\nsecond");
  assert.deepEqual(host.runs.filter(([n]) => n === "terminal.select"), []);   // Codex 没有灰色建议，不用读光标
  host.reset(); codexCore({ box: "" });
  const ui2 = await mount(await load(), { overlay: "ov" });
  assert.equal(ui2.ed().value(), "");
  assert.equal(ui2.has("pe-import"), false);
});

test("Codex 发送：先清空终端输入框再发，只发编辑器内容，只按 ctrl+u / ctrl+k", async () => {
  const st = codexCore({ box: "old half\nline two" });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "editor prompt" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "keys", "read", "get", "send"]);
  assert.deepEqual([...new Set(st.keysPressed)].sort(), ["ctrl+k", "ctrl+u"]);
  assert.equal(sends()[0].at(-1), "editor prompt");
  assert.equal(disk().attempt.status, "started");
  assert.match(ui.text(), /原来的内容已清掉/);
});

test("Codex 发送：输入框本来就空（占位文字），不按键；底部不再提示「不支持读取输入框」", async () => {
  codexCore({ box: "" });
  const ui = await mount(await load(), { overlay: "ov" });
  ui.ed().type("hello");
  host.hcCalls.length = 0;
  await sendAndSettle(ui);
  assert.deepEqual(host.hcCalls.map((a) => a[0]), ["get", "read", "send"]);
  assert.doesNotMatch(ui.text(), /一起提交/);
});

test("Codex 发送：清不干净就不发，草稿保留", async () => {
  codexCore({ box: "stuck text", stuck: true });
  host.files.set(FILE, JSON.stringify({ v: 2, address: "t6", draft: "editor prompt" }));
  const ui = await mount(await load(), { overlay: "ov" });
  ui.click("pe-import-dismiss");
  await sendAndSettle(ui);
  assert.equal(sends().length, 0);
  assert.equal(ui.ed().value(), "editor prompt");
  assert.match(ui.text(), /没能清空/);
});

test("Codex 的审批框、提问框：没有可打字的项，拒发、不按键，也不用 --force", async () => {
  for (const [status, fixtureName] of [
    [{ app: "codex", state: "blocked", kind: "permission" }, "dialog"],
    [{ app: "codex", state: "blocked", kind: "question" }, "question"],
  ]) {
    host.reset(); agentT6({ app: "codex" });
    const st = core({ status });
    st.read = () => ({ code: 0, stdout: JSON.stringify({ text: codexFixture(fixtureName) }), stderr: "" });
    const ui = await mount(await load(), { overlay: "ov" });
    ui.ed().type("keep me");
    await sendAndSettle(ui);
    assert.equal(sends().length, 0);
    assert.deepEqual(st.keysPressed, []);
    assert.match(ui.text(), /等你处理/);
  }
});

test("Codex 带 pe_mode：Shift+Tab 切模式；标题栏显示 default / plan mode", async () => {
  const st = codexCore({ box: "" });
  const ui = await mount(await load(), { overlay: "ov" });
  assert.equal(ctxOf(ui), "PeBody pe_mode");
  assert.match(ui.text(), /default/);
  await act(ui, CYCLE);
  await host.settle();
  assert.deepEqual(st.keysPressed, ["shift+tab"]);
  st.plan = true;
  await act(ui, CYCLE);
  await host.settle();
  assert.match(ui.text(), /plan mode/);
});
