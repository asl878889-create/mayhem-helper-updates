// 讀卡：對螢幕中央區域做中文 OCR，再用模糊比對找出已知海克斯名稱與位置。
const path = require("path");
const { createWorker, PSM } = require("tesseract.js");

let worker = null;
async function init(langDir) {
  if (worker) return worker;
  worker = await createWorker("chi_tra", 1, {
    langPath: langDir,
    cachePath: langDir,
    cacheMethod: "none",
    gzip: true,
    logger: () => {},
  });
  await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, preserve_interword_spaces: "1" });
  return worker;
}

// 只保留中日韓文字、英數，去掉空白與標點
const clean = (s) => String(s).replace(/[^㐀-鿿豈-﫿A-Za-z0-9]/g, "");
function bigrams(s) { const a = []; for (let i = 0; i < s.length - 1; i++) a.push(s.slice(i, i + 2)); return a.length ? a : [s]; }
// 名稱與 OCR 行的相似度：名稱的字在行內出現的比例（依序）與 bigram 重疊的綜合
function similarity(name, line) {
  if (!name || !line) return 0;
  if (line.includes(name)) return 1;
  const nb = bigrams(name), lb = new Set(bigrams(line));
  const bi = nb.filter((x) => lb.has(x)).length / nb.length;
  let j = 0, hit = 0;
  for (const ch of name) { const k = line.indexOf(ch, j); if (k >= 0) { hit++; j = k + 1; } }
  const seq = hit / name.length;
  return 0.5 * bi + 0.5 * seq;
}

// lines: [{text, bbox:{x0,y0,x1,y1}}]，names: 已知海克斯名稱
function matchCards(lines, names) {
  const found = [];
  for (const ln of lines) {
    const t = clean(ln.text);
    if (t.length < 2 || t.length > 14) continue;   // 名稱很短；長行是說明文字
    let best = null;
    for (const n of names) {
      if (Math.abs(n.length - t.length) > 3) continue;
      const s = similarity(n, t);
      // 4～5 字的名稱錯一個字也要認得（例如「超遠射擊」讀成「超遠X擊」）
      const need = n.length <= 2 ? 1 : n.length <= 3 ? 0.8 : n.length <= 5 ? 0.5 : 0.58;
      if (s >= need && (!best || s > best.s || (s === best.s && n.length > best.n.length))) best = { n, s };
    }
    if (best) found.push({ name: best.n, score: best.s, text: t, bbox: ln.bbox });
  }
  // 同名只留最像的那個；依 x 排序
  const by = new Map();
  for (const f of found) if (!by.has(f.name) || by.get(f.name).score < f.score) by.set(f.name, f);
  return [...by.values()].sort((a, b) => a.bbox.x0 - b.bbox.x0);
}

// 辨識元件卡住時重開
async function restart(langDir) { const w = worker; worker = null; try { if (w) await w.terminate(); } catch {} return init(langDir); }

async function recognize(png) {
  const w = worker;
  const { data } = await w.recognize(png, {}, { blocks: true, text: false });
  const lines = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) lines.push({ text: l.text, bbox: l.bbox });
  return lines;
}

module.exports = { restart, init, recognize, matchCards, similarity, clean };
