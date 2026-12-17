const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("rebuttalDesktop", {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke("rebuttal:pick-folder"),
  pickAttachments: (mode) => ipcRenderer.invoke("rebuttal:pick-attachments", mode),
  resolveDroppedFiles: (files) => {
    const paths = [];
    for (const f of files) {
      try {
        const p = webUtils.getPathForFile(f);
        if (p) paths.push(p);
      } catch {
        // ignore non-file items
      }
    }
    return ipcRenderer.invoke("rebuttal:inspect-paths", paths);
  },
  setGeminiBounds: (bounds) => ipcRenderer.send("rebuttal:set-gemini-bounds", bounds),
  reloadGemini: () => ipcRenderer.send("rebuttal:reload-gemini"),
  pasteToGemini: (text) => ipcRenderer.invoke("rebuttal:paste-to-gemini", text),
});
