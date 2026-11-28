// 大亂鬥助手（桌面版）
// - 透過 Riot 官方 Live Client Data API（127.0.0.1:2999）自動偵測英雄
// - 截取螢幕中央做中文 OCR，認出海克斯卡片，直接在卡片上方顯示「選這張／刷新／可留」
// - 不讀遊戲記憶體、不注入遊戲；疊加層是滑鼠可穿透的透明視窗
const { app, BrowserWindow, globalShortcut, ipcMain, screen, desktopCapturer, Tray, Menu, nativeImage } = require("electron");
const https = require("https");
const path = require("path");
const scanner = require("./scanner");
const updater = require("./updater");

const LIVE = { host: "127.0.0.1", port: 2999, path: "/liveclientdata/allgamedata" };
const agent = new https.Agent({ rejectUnauthorized: false }); // 遊戲本機自簽憑證

let panel = null, overlay = null, tray = null;
let inGame = false, lastKey = "", opaque = true;
let NAMES = [];             // 已知海克斯名稱（由面板載入資料後提供）
let scanning = false, ocrReady = false;
const TEST = process.argv.includes("--scan-always"); // 測試用：不在遊戲中也持續掃描
const TEST_IMG = (process.argv.find((a) => a.startsWith("--test-image=")) || "").slice(13); // 測試用：用圖片代替螢幕
const TEST_CLOSE = +((process.argv.find((a) => a.startsWith("--test-close-after=")) || "").slice(19)) || 0; // 測試用：幾毫秒後模擬選完
const T0 = Date.now();
const TEST_REOPEN = +((process.argv.find((a) => a.startsWith("--test-reopen=")) || "").slice(14)) || 0;

/* ---------- 視窗 ---------- */
function createPanel() {
  const wa = screen.getPrimaryDisplay().workArea;
  const w = 300, h = Math.min(240, wa.height - 40);
  panel = new BrowserWindow({
    width: w, height: h, x: wa.x + wa.width - w - 20, y: wa.y + 20, minWidth: 240, minHeight: 160,
    title: "大亂鬥助手", icon: path.join(__dirname, "icon.png"), frame: false, show: false,
    alwaysOnTop: true, backgroundColor: "#070d14",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, backgroundThrottling: false },
  });
  panel.setAlwaysOnTop(true, "screen-saver");
  panel.loadFile(path.join(__dirname, "app", "index.html"));
  panel.webContents.setWindowOpenHandler(({ url }) => { require("electron").shell.openExternal(url); return { action: "deny" }; });
  panel.on("close", (e) => { if (!app.isQuitting) { e.preventDefault(); panel.hide(); } });
  panel.on("show", () => syncBubble());
  panel.on("hide", () => syncBubble());
}
function createOverlay() {
  const d = screen.getPrimaryDisplay();
  overlay = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true, show: false,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, backgroundThrottling: false },
  });
  overlay.setAlwaysOnTop(true, "screen-saver");
  overlay.setIgnoreMouseEvents(true);   // 完全穿透，不攔截滑鼠（轉送滑鼠事件會讓遊戲中滑鼠卡頓）
  overlay.setContentProtection(true);   // 截圖讀卡時不要拍到自己的標籤
  overlay.loadFile(path.join(__dirname, "overlay.html"));
  overlay.once("ready-to-show", () => overlay.showInactive());
  overlay.webContents.on("did-finish-load", () => { send(panel, "buildreq"); send(overlay, "game", { on: inGame || TEST }); });   // 疊加層載入後補送出裝
}
let bubble = null;
function createBubble() {
  const wa = screen.getPrimaryDisplay().workArea;
  bubble = new BrowserWindow({
    width: 48, height: 48, x: wa.x + wa.width - 70, y: wa.y + Math.round(wa.height * 0.45),
    frame: false, transparent: true, resizable: false, skipTaskbar: true, hasShadow: false,
    alwaysOnTop: true, show: false, focusable: false,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true },
  });
  bubble.setAlwaysOnTop(true, "screen-saver");
  bubble.loadFile(path.join(__dirname, "bubble.html"));
}
/* ---------- 出裝小視窗：可拖曳，位置會記住 ---------- */
let buildWin = null, buildShown = true, buildHasRows = false;
const BUILD_POS = () => path.join(app.getPath("userData"), "buildpos.json");
function createBuildWin() {
  const wa = screen.getPrimaryDisplay().workArea;
  let pos = null; try { pos = JSON.parse(require("fs").readFileSync(BUILD_POS(), "utf8")); } catch {}
  const w = 360, h = 40;
  buildWin = new BrowserWindow({
    width: w, height: h, x: pos ? pos.x : wa.x + Math.round((wa.width - w) / 2), y: pos ? pos.y : wa.y + 4,
    frame: false, transparent: true, resizable: false, skipTaskbar: true, hasShadow: false,
    alwaysOnTop: true, show: false, focusable: false,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true },
  });
  buildWin.setAlwaysOnTop(true, "screen-saver");
  buildWin.loadFile(path.join(__dirname, "build.html"));
  buildWin.webContents.on("did-finish-load", () => send(panel, "buildreq"));
}
function syncBuild() {
  if (!buildWin || buildWin.isDestroyed()) return;
  if ((inGame || TEST) && buildShown && buildHasRows) buildWin.showInactive(); else buildWin.hide();
}
// 面板收起時顯示小按鈕，展開時藏起來
function syncBubble() { if (!bubble || !panel) return; if (panel.isVisible()) bubble.hide(); else bubble.showInactive(); }
const send = (w, ch, data) => { if (w && !w.isDestroyed()) w.webContents.send(ch, data); };
function togglePanel() { if (!panel) return; if (panel.isVisible()) panel.hide(); else panel.showInactive(); }

/* ---------- 英雄偵測 ---------- */
function fetchLive() {
  return new Promise((resolve) => {
    const req = https.get({ ...LIVE, agent, timeout: 1500 }, (res) => {
      let body = ""; res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => { if (res.statusCode !== 200) return resolve(null); try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}
function myChampion(d) {
  const ap = d.activePlayer || {};
  const me = ap.riotId || ap.summonerName || "";
  const list = d.allPlayers || [];
  const p = list.find((x) => (x.riotId && x.riotId === me) || (x.summonerName && x.summonerName === me))
    || list.find((x) => me && x.riotIdGameName && me.startsWith(x.riotIdGameName + "#"));
  if (!p) return null;
  const raw = p.rawChampionName || "";
  const key = raw.startsWith("game_character_displayname_") ? raw.slice("game_character_displayname_".length) : "";
  return { key, name: p.championName || "", mode: (d.gameData || {}).gameMode || "" };
}
async function pollLive() {
  const d = await fetchLive();
  const c = d && myChampion(d);
  if (c && (c.key || c.name)) {
    const newGame = !inGame, changed = (c.key || c.name) !== lastKey;
    inGame = true; lastKey = c.key || c.name;
    if (newGame || changed) {
      send(panel, "champ", { ...c, newGame });
      if (newGame) { send(overlay, "game", { on: true }); buildShown = true; syncBuild(); }
      if (newGame && panel && panel.isVisible()) panel.hide(); // 開局自動收起面板，只留卡片標籤
      send(overlay, "toast", { text: `大亂鬥助手已連線：${c.name || c.key}，看到海克斯卡時會自動標示`, ms: 6000 });
      log("game", c);
      if (!adminHinted && !isAdmin()) {
        adminHinted = true;
        setTimeout(() => toast("遊戲中快捷鍵沒反應的話：點右下角六角形圖示 →「以系統管理員身分重開」", 8000), 6500);
      }
      session = null; lastClosed = null;
    }
    send(panel, "status", { inGame: true, champ: c.name || c.key });
  } else {
    if (inGame) { send(panel, "status", { inGame: false }); send(overlay, "game", { on: false }); send(overlay, "cards", []); }
    inGame = false; syncBuild();
  }
  setTimeout(pollLive, inGame ? 5000 : 3000);
}

/* ---------- 讀卡 ---------- */
// 一次「選卡畫面」的狀態：每個卡位的名稱與是否已刷新過
let session = null, misses = 0, lastClosed = null;
const REGION = { x: 0.08, y: 0.08, w: 0.84, h: 0.75 }; // 螢幕上掃描的範圍（比例）

async function capture() {
  const d = screen.getPrimaryDisplay();
  const sf = d.scaleFactor || 1;
  // 截圖最多 1080 高就夠讀卡名，2K／4K 螢幕不用全解析度（省 CPU）
  const k = Math.min(1, 1080 / (d.bounds.height * sf));
  const W = Math.round(d.bounds.width * sf * k), H = Math.round(d.bounds.height * sf * k);
  if (TEST_IMG) {
    let img = nativeImage.createFromPath(TEST_IMG), size = img.getSize();
    const dt = Date.now() - T0;
    if (TEST_CLOSE && dt > TEST_CLOSE && !(TEST_REOPEN && dt > TEST_CLOSE + TEST_REOPEN)) img = nativeImage.createFromBitmap(Buffer.alloc(size.width * size.height * 4), size);
    const rect = { x: Math.round(size.width * REGION.x), y: Math.round(size.height * REGION.y), width: Math.round(size.width * REGION.w), height: Math.round(size.height * REGION.h) };
    return { png: img.crop(rect).toPNG(), rect, toDip: size.width / d.bounds.width, height: size.height, width: size.width };
  }
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: W, height: H } });
  const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[0];
  if (!src) return null;
  const img = src.thumbnail, size = img.getSize();
  const rect = { x: Math.round(size.width * REGION.x), y: Math.round(size.height * REGION.y),
    width: Math.round(size.width * REGION.w), height: Math.round(size.height * REGION.h) };
  return { png: img.crop(rect).toPNG(), rect, toDip: size.width / d.bounds.width, height: size.height, width: size.width };
}

// 找出同一列（y 接近）的卡片名稱，至少 2 張才算選卡畫面
function pickRow(found, cap) {
  const H = cap.height, W = cap.width;
  const cy = (f) => cap.rect.y + (f.bbox.y0 + f.bbox.y1) / 2, cx = (f) => cap.rect.x + (f.bbox.x0 + f.bbox.x1) / 2;
  // 選卡畫面的卡名在畫面中段；右下角的已選海克斯、計分板之類的字不算
  const mid = found.filter((f) => cy(f) > H * 0.2 && cy(f) < H * 0.75);
  let best = [];
  for (const f of mid) {
    const row = mid.filter((g) => Math.abs(cy(g) - cy(f)) < H * 0.06).sort((p, q) => cx(p) - cx(q));
    // 卡片之間距離很寬；擠在一起的字不是選卡畫面
    const spread = [];
    for (const g of row) if (!spread.length || cx(g) - cx(spread[spread.length - 1]) > W * 0.12) spread.push(g);
    if (spread.length > best.length) best = spread;
  }
  return best.length >= 2 ? best.slice(0, 4) : [];
}

/* ---------- 診斷紀錄：桌面「大亂鬥助手紀錄」資料夾 ---------- */
const fs = require("fs");
let LOGDIR = null;
function logDir() { if (!LOGDIR) { LOGDIR = path.join(app.getPath("desktop"), "大亂鬥助手紀錄"); fs.mkdirSync(LOGDIR, { recursive: true }); } return LOGDIR; }
function log(...a) { try { fs.appendFileSync(path.join(logDir(), "log.txt"), new Date().toLocaleString() + " " + a.map((x) => (x instanceof Error ? x.stack : typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\r\n"); } catch {} }
const toast = (text, ms) => send(overlay, "toast", { text, ms: ms || 5000 });
let ocrErr = "";

const LANG_DIR = path.join(__dirname, "node_modules", "@tesseract.js-data", "chi_tra", "4.0.0_best_int");
const SKILL_CARDS = ["重金屬", "力量金屬", "鞭擊金屬", "末日金屬"];
async function scanOnce(diag) {
  if (diag) {
    if (!ocrReady) { toast("讀卡元件還沒載入完成" + (ocrErr ? "：" + ocrErr : "，請等幾秒再按"), 8000); log("diag: ocr not ready", ocrErr); return; }
    if (!NAMES.length) { toast("海克斯資料還沒載入，請開一下面板（Ctrl+Shift+H）"); return; }
    toast("讀卡中…", 2000);
  }
  if (scanning || !ocrReady || !NAMES.length) return;
  scanning = true;
  try {
    // 截圖當下的滑鼠位置（辨識要花時間，等辨識完再讀滑鼠會晚 1 秒以上）
    const cur = screen.getCursorScreenPoint().x;
    const cap = await capture();
    if (!cap) { if (diag) toast("截不到螢幕畫面"); log("capture null"); return; }
    // 辨識卡住（超過 8 秒）就放棄這次，避免之後都不再讀卡
    const lines = await Promise.race([scanner.recognize(cap.png), new Promise((_, rej) => setTimeout(() => rej(new Error("ocr timeout")), 8000))]);
    const found = scanner.matchCards(lines, NAMES);
    let row = pickRow(found, cap);
    if (diag && !row.length && found.length === 1 && found[0].score >= 0.9) row = found;   // 手動讀卡時只讀到一張也標
    if (diag) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      try {
        fs.writeFileSync(path.join(logDir(), `讀卡-${stamp}.png`), cap.png);
        fs.writeFileSync(path.join(logDir(), `讀卡-${stamp}.txt`), "讀到的文字：\r\n" + lines.map((l) => l.text.trim()).join("\r\n") + "\r\n\r\n比對到：\r\n" + found.map((f) => `${f.name} (${f.score.toFixed(2)}) <- ${f.text}`).join("\r\n"));
      } catch (e) { log(e); }
      const txt = lines.map((l) => scanner.clean(l.text)).filter((x) => x.length >= 2).slice(0, 6).join("／");
      toast(row.length ? `讀到：${row.map((f) => f.name).join("、")}` : `沒認出海克斯。讀到的字：${txt || "（沒有）"}。截圖已存到桌面「大亂鬥助手紀錄」`, 9000);
      log("diag", { inGame, lines: lines.length, found: found.map((f) => f.name + ":" + f.text) });
    }
    if (row.length) {
      misses = 0;
      const cards = row.map((f) => {
        const cx = (cap.rect.x + (f.bbox.x0 + f.bbox.x1) / 2) / cap.toDip;
        const top = (cap.rect.y + f.bbox.y0) / cap.toDip;
        return { name: f.name, cx, top, h: (f.bbox.y1 - f.bbox.y0) / cap.toDip };
      });
      // 卡位比對：同一位置換了名字 = 這張刷新過
      const W = cap.width / cap.toDip;
      if (!session) {
        // 剛記錄完（90 秒內）又看到卡，或有 2 張以上跟上次一樣 → 同一個選卡畫面：這輪已鎖住，不再標示、不再記錄
        const names = cards.map((c) => c.name);
        // 同一個畫面：剛選完不久，而且有 2 張以上同名
        const same = lastClosed && Date.now() - lastClosed.time < 120000 &&
          names.filter((n) => lastClosed.names.includes(n)).length >= 2;
        // 技能強化卡（重金屬／力量金屬／鞭擊金屬／末日金屬）不是正式輪次：只標示不記錄
        const extra = !same && names.some((n) => SKILL_CARDS.includes(n));
        // 同一個畫面又出現 = 剛剛是誤判選完：撤銷自動記錄，繼續標示這一輪
        if (same) { session = lastClosed.session; if (!session.extra) send(panel, "reopen", {}); log("same screen again, undo auto record", names); }
        else { session = { extra, slots: cards.map((c) => ({ cx: c.cx, name: c.name, rerolled: false, top: c.top, h: c.h })) }; log("cards", names);
          // 只讀到 1～2 張：自動存截圖和辨識文字，方便查哪張沒讀到
          if (cards.length < 3) try {
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            fs.writeFileSync(path.join(logDir(), `少讀-${stamp}.png`), cap.png);
            fs.writeFileSync(path.join(logDir(), `少讀-${stamp}.txt`), lines.map((l) => l.text.trim()).join("\r\n"));
          } catch (e) { log(e); }
        }
        lastClosed = null;
      }
      session.seen = Date.now(); session.cursorX = null; session.lastCur = cur;
      // 穩定標籤：每個卡位記住名字；同一個新名字連續讀到 2 次才算真的刷新（避免讀錯一次標籤就亂跳）
      cards.forEach((c) => {
        let s = session.slots.find((s) => Math.abs(s.cx - c.cx) < W * 0.08);
        if (!s) { if (session.slots.length >= 4) return; s = { cx: c.cx, name: c.name, rerolled: false }; session.slots.push(s); }
        s.top = c.top; s.h = c.h;
        if (s.name === c.name) { s.pending = null; return; }
        if (s.pending === c.name) s.pendN = (s.pendN || 0) + 1; else { s.pending = c.name; s.pendN = 1; }
        if (s.pendN >= 2) { log("reroll", s.name, "->", c.name); s.rerolled = true; s.name = c.name; s.pending = null; }
      });
      // 這次沒讀到的卡位沿用上次的名字，標籤不會少一張
      const out = session.slots.filter((s) => s.top != null).sort((p, q) => p.cx - q.cx)
        .map((s) => ({ name: s.name, cx: s.cx, top: s.top, h: s.h, rerolled: s.rerolled }));
      cards.length = 0; cards.push(...out);
      session.last = cards;
      send(panel, "cards", session.extra ? cards.map((c) => ({ ...c, extra: true })) : cards);
    } else if (session) {
      // 連續 1.5 秒沒看到卡片才收標籤（滑鼠移到卡上的放大說明會暫時蓋住名字）
      if (Date.now() - (session.seen || 0) > 1500) send(overlay, "cards", []);
      // 卡片剛消失時滑鼠在哪張卡上 = 你點的那張
      if (session.cursorX == null) session.cursorX = cur;
      // 卡片消失超過 15 秒才算選完（滑鼠移到卡上的說明、特效、刷新閃爍都不算）
      if (Date.now() - (session.seen || 0) > 15000) {
        const last = session.last || [], names = last.map((c) => c.name);
        let chosen = null;
        if (session.cursorX != null && last.length) {
          const near = last.reduce((a, b) => (Math.abs(b.cx - session.cursorX) < Math.abs(a.cx - session.cursorX) ? b : a));
          const gap = last.length > 1 ? Math.min(...last.slice(1).map((c, i) => Math.abs(c.cx - last[i].cx))) : 400;
          if (Math.abs(near.cx - session.cursorX) < gap * 0.6) chosen = near.name;   // 滑鼠要落在卡片範圍內才算
        }
        // 備援：卡片最後一次還在畫面上時滑鼠所在的卡
        if (!chosen && session.lastCur != null && last.length) {
          const near = last.reduce((a, b) => (Math.abs(b.cx - session.lastCur) < Math.abs(a.cx - session.lastCur) ? b : a));
          const gap = last.length > 1 ? Math.min(...last.slice(1).map((c, i) => Math.abs(c.cx - last[i].cx))) : 400;
          if (Math.abs(near.cx - session.lastCur) < gap * 0.6) chosen = near.name;
        }
        log("closed", { names, chosen, cursorX: session.cursorX, lastCur: session.lastCur, cardsX: last.map((c) => Math.round(c.cx)) });
        send(panel, "closed", { names, chosen, extra: !!session.extra });
        send(overlay, "cards", []);
        lastClosed = { time: Date.now(), names, session };
        session = null; misses = 0;
      }
    }
  } catch (e) {
    console.error("scan", e); log("scan error", e);
    if (e && e.message === "ocr timeout") { ocrReady = false; scanner.restart(LANG_DIR).then(() => { ocrReady = true; log("ocr restarted"); }).catch((x) => log("ocr restart", x)); } if (diag) toast("讀卡出錯：" + (e && e.message || e), 8000);
  } finally { scanning = false; }
}
function scanLoop() {
  const active = inGame || TEST;
  (active ? scanOnce() : Promise.resolve()).finally(() => setTimeout(scanLoop, session && Date.now() - (session.seen || 0) < 1500 ? 600 : 2000));
}

/* ---------- IPC ---------- */
ipcMain.on("names", (_e, names) => { NAMES = names || []; });
// 面板算好每張卡的建議後回傳，轉給疊加層畫在卡片上
ipcMain.on("verdicts", (_e, list) => { send(overlay, "cards", list); });
ipcMain.on("recorded", (_e, d) => { send(overlay, "toast", d); });
ipcMain.on("build", (_e, d) => { send(buildWin, "build", d); if (d && d.rows && d.rows.length) { buildHasRows = true; syncBuild(); } });
ipcMain.on("build-size", (_e, d) => { if (buildWin && d && d.w > 0 && d.h > 0) buildWin.setSize(Math.min(1200, d.w), Math.min(200, d.h)); });
ipcMain.on("build-move", (_e, d) => { if (!buildWin) return; const [x, y] = buildWin.getPosition(); buildWin.setPosition(Math.round(x + d.dx), Math.round(y + d.dy)); });
ipcMain.on("build-save", () => { if (!buildWin) return; const [x, y] = buildWin.getPosition(); try { require("fs").writeFileSync(BUILD_POS(), JSON.stringify({ x, y })); } catch {} });
ipcMain.on("ready", () => { if (inGame && lastKey) send(panel, "champ", { key: lastKey, name: "", newGame: false }); });
ipcMain.on("overlay-mouse", () => {});
ipcMain.on("bubble-move", (_e, d) => {
  if (!bubble) return; const [x, y] = bubble.getPosition(); bubble.setPosition(Math.round(x + d.dx), Math.round(y + d.dy));
});
ipcMain.on("win", (_e, a) => {
  if (!panel) return;
  if (a === "open") { panel.showInactive(); return; }
  if (a === "min" || a === "close") panel.hide();
  else if (a === "opacity") { opaque = !opaque; panel.setOpacity(opaque ? 1 : 0.8); }
});

/* ---------- 快捷鍵：主要＋備用組合，註冊失敗會提示 ---------- */
const KEYS = [
  ["H", "開／關面板", () => togglePanel()],
  ["S", "立即讀卡", () => scanOnce(true)],
  ["B", "顯示／隱藏出裝", () => (buildShown = !buildShown, syncBuild())],
  ["O", "面板半透明", () => { if (!panel) return; opaque = !opaque; panel.setOpacity(opaque ? 1 : 0.8); }],
];
let keyReport = "";
function registerKeys() {
  globalShortcut.unregisterAll();
  const bad = [];
  for (const [k, label, fn] of KEYS) {
    const a = globalShortcut.register("Control+Shift+" + k, fn);
    const b = globalShortcut.register("Alt+Shift+" + k, fn);   // 備用：Alt+Shift
    if (!a && !b) bad.push(`${label}（Ctrl+Shift+${k}）`);
    log("hotkey", k, { ctrl: a, alt: b });
  }
  keyReport = bad.length ? "這些快捷鍵被其他程式佔用：" + bad.join("、") : "";
}
function isAdmin() {
  if (process.platform !== "win32") return true;
  try { require("child_process").execSync("net session", { stdio: "ignore", windowsHide: true }); return true; } catch { return false; }
}
function relaunchAsAdmin() {
  const exe = process.execPath.replace(/'/g, "''");
  require("child_process").spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Sleep -Seconds 2; Start-Process -FilePath '${exe}' -Verb RunAs`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  setTimeout(() => { app.isQuitting = true; app.quit(); }, 500);
}
let adminHinted = false;

// 只允許開一個：重複開啟時把面板叫出來（兩個同時開會搶快捷鍵）
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on("second-instance", () => { if (panel) panel.showInactive(); });

app.whenReady().then(async () => {
  if (!gotLock) return;
  createPanel();
  createOverlay();
  createBubble();
  createBuildWin();
  const icon = nativeImage.createFromPath(path.join(__dirname, "icon.png")).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip("大亂鬥助手（Ctrl+Shift+H 開面板）");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "開啟／隱藏面板（Ctrl+Shift+H）", click: togglePanel },
    { label: "立即讀卡（Ctrl+Shift+S）", click: () => scanOnce(true) },
    { label: "顯示／隱藏出裝（Ctrl+Shift+B）", click: () => (buildShown = !buildShown, syncBuild()) },
    { type: "separator" },
    { label: "以系統管理員身分重開（遊戲中快捷鍵沒反應時用）", click: relaunchAsAdmin },
    { label: "結束大亂鬥助手", click: () => { app.isQuitting = true; app.quit(); } },
  ]));
  tray.on("click", togglePanel);
  registerKeys();
  // 第一次執行沒有遊戲時，先打開面板讓使用者知道程式在跑
  panel.once("ready-to-show", () => { if (!inGame) panel.showInactive(); });
  pollLive();
  setTimeout(autoUpdate, 4000);
  setTimeout(() => { if (keyReport) toast(keyReport + "；請改用 Alt+Shift+同一個字母，或點右下角圖示", 9000); }, 2500);
  const langDir = LANG_DIR;
  try { await scanner.init(langDir); ocrReady = true; log("ocr ready"); } catch (e) { ocrErr = String(e && e.message || e); log("ocr init", e); toast("讀卡元件載入失敗：" + ocrErr, 10000); }
  scanLoop();
});
/* ---------- 自動更新（不在遊戲中才更新，更新完自動重開） ---------- */
async function autoUpdate() {
  if (!app.isPackaged) return;   // 開發／測試時不更新，避免蓋掉原始碼
  try {
    const r = await updater.check(__dirname, log);
    if (r.updated) {
      if (inGame) {
        // 遊戲中：檔案已更新，只重新載入面板和疊加層，不重開程式
        if (panel) panel.reload();
        if (overlay) overlay.reload();
        if (bubble) bubble.reload();
        setTimeout(() => toast(`已更新 ${r.version || ""}`, 2500), 1500);
      } else {
        toast(`已更新 ${r.version || ""}，重開中…`, 2500);
        setTimeout(() => { app.isQuitting = true; app.relaunch(); app.exit(0); }, 2500);
        return;
      }
    }
  } catch (e) { log("update check failed", String(e && e.message || e)); }
  setTimeout(autoUpdate, 10 * 60 * 1000);
}
app.on("will-quit", () => globalShortcut.unregisterAll());
app.on("before-quit", () => { app.isQuitting = true; });
app.on("window-all-closed", () => {});
