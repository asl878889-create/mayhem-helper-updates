const { contextBridge, ipcRenderer } = require("electron");
const on = (ch) => (cb) => ipcRenderer.on(ch, (_e, d) => cb(d));
contextBridge.exposeInMainWorld("mayhemDesktop", {
  onChamp: on("champ"),
  onStatus: on("status"),
  onCards: on("cards"),
  onClosed: on("closed"),
  onReopen: on("reopen"),
  onToast: on("toast"),
  onBuild: on("build"),
  onBuildReq: on("buildreq"),
  onGame: on("game"),
  ready: () => ipcRenderer.send("ready"),
  win: (a) => ipcRenderer.send("win", a),
  bubbleMove: (dx, dy) => ipcRenderer.send("bubble-move", { dx, dy }),
  names: (list) => ipcRenderer.send("names", list),
  verdicts: (list) => ipcRenderer.send("verdicts", list),
  recorded: (d) => ipcRenderer.send("recorded", d),
  build: (d) => ipcRenderer.send("build", d),
  buildSize: (w, h) => ipcRenderer.send("build-size", { w, h }),
  buildMove: (dx, dy) => ipcRenderer.send("build-move", { dx, dy }),
  buildSave: () => ipcRenderer.send("build-save"),
  overlayMouse: (on) => ipcRenderer.send("overlay-mouse", on),
});
