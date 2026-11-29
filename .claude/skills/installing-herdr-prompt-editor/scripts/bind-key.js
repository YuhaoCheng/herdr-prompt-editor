// 用 macOS 自带的 JXA 往 Herdr 的 keys.json 里加一条 global 快捷键，不依赖 python/node。
// 用法：osascript -l JavaScript bind-key.js <keys.json> <键> <命令> <force:0|1>
// 输出一行：bound / already / taken:<段:原命令,…> / replaced:<段:原命令,…> / error:<原因>
// 这个键在任一段里绑了别的命令都算占用（layout:、terminal 等段比 global 优先），force 才会把它们都删掉。

function merge(text, key, action, force) {
  let k;
  try { k = JSON.parse(text); } catch (e) { return { status: "error:keys.json 不是合法 JSON（" + e.message + "）" }; }
  const isSection = (v) => v && typeof v === "object" && !Array.isArray(v);
  const others = [];
  for (const [name, sec] of Object.entries(k)) {
    if (!isSection(sec) || !(key in sec) || (name === "global" && sec[key] === action)) continue;
    others.push(name + ":" + (typeof sec[key] === "string" ? sec[key] : JSON.stringify(sec[key])));
  }
  if (!others.length && isSection(k.global) && k.global[key] === action) return { status: "already" };
  if (others.length && !force) return { status: "taken:" + others.join(",") };
  for (const sec of Object.values(k)) if (isSection(sec)) delete sec[key];
  k.global = Object.assign({ [key]: action }, k.global);
  return { status: others.length ? "replaced:" + others.join(",") : "bound", text: JSON.stringify(k, null, 2) + "\n" };
}

function run(argv) {
  ObjC.import("Foundation");
  const [path, key, action, force] = argv;
  const text = ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, $()));
  if (typeof text !== "string") return "error:读不到 " + path;
  const r = merge(text, key, action, force === "1");
  if (r.text && !$(r.text).writeToFileAtomicallyEncodingError(path, true, $.NSUTF8StringEncoding, $())) return "error:写不进 " + path;
  return r.status;
}
