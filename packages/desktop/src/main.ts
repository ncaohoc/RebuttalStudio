import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, WebContentsView, clipboard, dialog, ipcMain, nativeImage, shell } from "electron";
import { startStudioServer } from "@rebuttal/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The installed app keeps these next to the bundled main process (see scripts/package.mjs)
const preloadPath = app.isPackaged
  ? path.join(__dirname, "preload.cjs")
  : path.resolve(__dirname, "../src/preload.cjs");
const webDistDir = app.isPackaged
  ? path.join(process.resourcesPath, "web")
  : path.resolve(__dirname, "../../web/dist");

let mainWindow: BrowserWindow | null = null;
let geminiView: WebContentsView | null = null;
let geminiAttached = false;
let closeServer: (() => Promise<void>) | null = null;

async function createStudioWindow() {
  const server = await startStudioServer({
    port: Number(process.env.REBUTTAL_PORT ?? 4317),
    webDistDir,
    defaultProjectDir: path.join(app.getPath("documents"), "RebuttalStudio"),
    installDir: app.isPackaged ? path.dirname(process.execPath) : undefined,
  });
  const { url } = server;
  closeServer = () => server.app.close();

  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    title: "RebuttalStudio",
    backgroundColor: "#090d16",
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  // Links in agent replies open in the default browser, never inside the studio window
  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (/^https?:\/\//i.test(targetUrl)) void shell.openExternal(targetUrl);
    return { action: "deny" };
  });

  // Create persistent embedded Gemini Web view (keeps user's Google login)
  geminiView = new WebContentsView({
    webPreferences: {
      partition: "persist:gemini-web",
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  geminiView.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    // Allow Google Auth popups inside Electron, open other external links in default browser
    if (
      targetUrl.startsWith("https://accounts.google.com") ||
      targetUrl.startsWith("https://gemini.google.com")
    ) {
      return { action: "allow" };
    }
    void shell.openExternal(targetUrl);
    return { action: "deny" };
  });

  void geminiView.webContents.loadURL("https://gemini.google.com");

  const startUrl = process.env.REBUTTAL_DEV_URL || url;
  await mainWindow.loadURL(startUrl).catch((err) => {
    // Reloading (Ctrl+R) while the first page is still opening aborts that load; the new one replaces it
    if (err?.code !== "ERR_ABORTED") throw err;
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    geminiView = null;
    geminiAttached = false;
  });
}

ipcMain.handle("rebuttal:pick-folder", async () => {
  if (!mainWindow) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"],
    title: "Select Workspace Directory",
  });
  return res.canceled ? null : res.filePaths[0] ?? null;
});

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i;

function buildAttachmentItem(p: string, forcedKind?: "file" | "folder") {
  const stat = fs.statSync(p);
  const kind: "file" | "folder" = forcedKind ?? (stat.isDirectory() ? "folder" : "file");
  const isImage = kind === "file" && IMAGE_EXT_RE.test(p);
  let previewDataUrl: string | undefined;

  if (isImage) {
    try {
      if (/\.svg$/i.test(p) && stat.size < 256 * 1024) {
        const b64 = fs.readFileSync(p).toString("base64");
        previewDataUrl = `data:image/svg+xml;base64,${b64}`;
      } else {
        const img = nativeImage.createFromPath(p);
        if (!img.isEmpty()) {
          previewDataUrl = img.resize({ width: 128 }).toDataURL();
        }
      }
    } catch {
      // fallback to icon chip
    }
  }

  return {
    path: p,
    name: path.basename(p) || p,
    kind,
    isImage,
    previewDataUrl,
  };
}

ipcMain.handle("rebuttal:pick-attachments", async (_event, mode: "file" | "folder") => {
  if (!mainWindow) return [];
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: [mode === "folder" ? "openDirectory" : "openFile", "multiSelections"],
    title: mode === "folder" ? "Attach Folder(s)" : "Attach File(s)",
  });
  if (res.canceled) return [];
  return res.filePaths
    .map((p) => {
      try {
        return buildAttachmentItem(p, mode);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
});

ipcMain.handle("rebuttal:inspect-paths", async (_event, paths: string[]) => {
  const results = [];
  for (const p of paths ?? []) {
    try {
      results.push(buildAttachmentItem(p));
    } catch {
      // skip inaccessible path
    }
  }
  return results;
});

ipcMain.on(
  "rebuttal:set-gemini-bounds",
  (_event, bounds: { x: number; y: number; width: number; height: number } | null) => {
    if (!mainWindow || !geminiView) return;
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
      if (geminiAttached) {
        mainWindow.contentView.removeChildView(geminiView);
        geminiAttached = false;
      }
      return;
    }
    if (!geminiAttached) {
      mainWindow.contentView.addChildView(geminiView);
      geminiAttached = true;
    }
    geminiView.setBounds(bounds);
  }
);

ipcMain.on("rebuttal:reload-gemini", () => {
  geminiView?.webContents.reload();
});

ipcMain.handle("rebuttal:paste-to-gemini", async (_event, text: string) => {
  clipboard.writeText(text);
  geminiView?.webContents.focus();
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createStudioWindow().catch((err) => {
      dialog.showErrorBox("RebuttalStudio failed to start", err instanceof Error ? err.message : String(err));
      app.quit();
    });
  });
}

// Stop running agents and terminals instead of leaving them behind
app.on("will-quit", (event) => {
  if (!closeServer) return;
  event.preventDefault();
  const close = closeServer;
  closeServer = null;
  const timeout = new Promise((resolve) => setTimeout(resolve, 3000));
  void Promise.race([close().catch(() => {}), timeout]).then(() => app.exit());
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
