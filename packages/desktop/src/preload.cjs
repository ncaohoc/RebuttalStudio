const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hivemindDesktop", {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke("hivemind:pick-folder"),
  pickAttachments: (mode) => ipcRenderer.invoke("hivemind:pick-attachments", mode),
  setGeminiBounds: (bounds) => ipcRenderer.send("hivemind:set-gemini-bounds", bounds),
  reloadGemini: () => ipcRenderer.send("hivemind:reload-gemini"),
  pasteToGemini: (text) => ipcRenderer.invoke("hivemind:paste-to-gemini", text),
});
