// 自動更新：從公開儲存庫抓 manifest.json，比對每個檔案的 sha256，只下載有變的檔案。
// 檔案寫進程式自己的資料夾（resources/app），寫完後重新啟動程式。
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const BASE = "https://raw.githubusercontent.com/asl878889-create/mayhem-helper-updates/main/";

function get(url, asText) {
  return new Promise((resolve, reject) => {
    https.get(url + (url.includes("?") ? "&" : "?") + "t=" + Date.now(), { headers: { "User-Agent": "mayhem-helper" }, timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error("HTTP " + res.statusCode + " " + url)); }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const b = Buffer.concat(chunks); resolve(asText ? b.toString("utf8") : b); });
    }).on("error", reject).on("timeout", function () { this.destroy(new Error("timeout")); });
  });
}
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// 回傳 {updated: 檔案數, version}；沒有更新回傳 updated 0
async function check(appDir, log) {
  const man = JSON.parse(await get(BASE + "manifest.json", true));
  const todo = [];
  for (const [rel, hash] of Object.entries(man.files || {})) {
    if (rel.includes("..") || path.isAbsolute(rel)) continue;   // 只允許寫進程式資料夾
    const p = path.join(appDir, rel);
    let cur = null;
    try { cur = sha(fs.readFileSync(p)); } catch {}
    if (cur !== hash) todo.push([rel, hash, p]);
  }
  if (!todo.length) return { updated: 0, version: man.version };
  // 先全部下載並驗證，再一次寫入，避免更新到一半
  const got = [];
  for (const [rel, hash, p] of todo) {
    const buf = await get(BASE + "files/" + rel.split("/").map(encodeURIComponent).join("/"));
    if (sha(buf) !== hash) throw new Error("檔案驗證失敗：" + rel);
    got.push([p, buf]);
  }
  for (const [p, buf] of got) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p + ".new", buf);
    fs.renameSync(p + ".new", p);
  }
  log && log("updated", todo.map((x) => x[0]));
  return { updated: todo.length, version: man.version, notes: man.notes || "" };
}

module.exports = { check, BASE };
