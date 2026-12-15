const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("hivemindDesktop", {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke("hivemind:pick-folder"),
  pickAttachments: (mode) => ipcRenderer.invoke("hivemind:pick-attachments", mode),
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
    return ipcRenderer.invoke("hivemind:inspect-paths", paths);
  },
  setGeminiBounds: (bounds) => ipcRenderer.send("hivemind:set-gemini-bounds", bounds),
  reloadGemini: () => ipcRenderer.send("hivemind:reload-gemini"),
  pasteToGemini: (text) => ipcRenderer.invoke("hivemind:paste-to-gemini", text),
});
