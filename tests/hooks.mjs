// node 测试用：把 main.js 里 import 的 "herdr" "gpui-kit" "gpui-base" "fs/promises" 指到 fake-host.mjs，
// 并把 main.js 按 ES module 加载（仓库根目录没有 package.json）。
// 只认 main.js 这一个文件，不依赖仓库 clone 到哪儿。
const FAKE = new URL("./fake-host.mjs", import.meta.url).href;
const MAIN = new URL("../main.js", import.meta.url).href;
const HOST = new Set(["herdr", "gpui-kit", "gpui-base", "fs/promises"]);
const isMain = (url) => Boolean(url) && String(url).split("?")[0] === MAIN;

export async function resolve(specifier, context, next) {
  if (HOST.has(specifier) && isMain(context.parentURL)) return { url: FAKE, shortCircuit: true };
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (isMain(url) && url.split("?")[0].endsWith(".js")) return next(url, { ...context, format: "module" });
  return next(url, context);
}
