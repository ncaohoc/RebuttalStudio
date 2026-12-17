import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Copy, FileText, FolderOpen, Paperclip, RefreshCw } from "lucide-react";
import type { AttachmentInfo } from "@rebuttal/shared";
import { api } from "../api";

interface FsEntry {
  name: string;
  relPath: string;
  absPath: string;
  kind: "file" | "folder";
  size: number;
}

interface Props {
  sessionId: string;
  projectName: string;
  onAttachToChat: (att: AttachmentInfo) => void;
}

export const RepoExplorerTab: React.FC<Props> = ({ sessionId, projectName, onAttachToChat }) => {
  const [treeByDir, setTreeByDir] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selectedFile, setSelectedFile] = useState<{
    relPath: string;
    absPath: string;
    content: string;
    isBinary: boolean;
    size: number;
    truncated: boolean;
  } | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);

  const loadDir = async (dir = "") => {
    const res = await api.listRepoFiles(sessionId, dir);
    setTreeByDir((prev) => ({ ...prev, [dir]: res.entries }));
  };

  useEffect(() => {
    setTreeByDir({});
    setExpanded({});
    setSelectedFile(null);
    if (sessionId) void loadDir("");
  }, [sessionId]);

  const toggleFolder = async (entry: FsEntry) => {
    const next = !expanded[entry.relPath];
    setExpanded((prev) => ({ ...prev, [entry.relPath]: next }));
    if (next && !treeByDir[entry.relPath]) {
      await loadDir(entry.relPath);
    }
  };

  const openFile = async (entry: FsEntry) => {
    setLoadingFile(true);
    try {
      const res = await api.readRepoFile(sessionId, entry.relPath);
      setSelectedFile(res);
    } finally {
      setLoadingFile(false);
    }
  };

  const renderNodes = (dir: string, depth: number) => {
    const list = treeByDir[dir] ?? [];
    return list.map((entry) => {
      const isOpen = Boolean(expanded[entry.relPath]);
      const isSelected = selectedFile?.relPath === entry.relPath;
      return (
        <React.Fragment key={entry.relPath}>
          <div
            className={`session-item ${isSelected ? "active" : ""}`}
            style={{
              padding: "4px 6px",
              paddingLeft: 8 + depth * 14,
              fontSize: 12,
              marginBottom: 1,
            }}
            onClick={() => (entry.kind === "folder" ? void toggleFolder(entry) : void openFile(entry))}
            title={entry.relPath}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, flex: 1 }}>
              {entry.kind === "folder" ? (
                <>
                  {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  <FolderOpen size={12} color="var(--cyan)" />
                </>
              ) : (
                <>
                  <span style={{ width: 11 }} />
                  <FileText size={12} color="var(--text-2)" />
                </>
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {entry.name}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              style={{ padding: "1px 4px", border: "none", background: "transparent", opacity: 0.7 }}
              onClick={(e) => {
                e.stopPropagation();
                onAttachToChat({ path: entry.absPath, name: entry.name, kind: entry.kind });
              }}
              title={`Attach "${entry.name}" to Chat`}
            >
              <Paperclip size={10} />
            </button>
          </div>
          {entry.kind === "folder" && isOpen && renderNodes(entry.relPath, depth + 1)}
        </React.Fragment>
      );
    });
  };

  const lines = selectedFile && !selectedFile.isBinary ? selectedFile.content.split(/\r?\n/) : [];

  return (
    <div style={{ flex: 1, display: "flex", minHeight: 0, minWidth: 0 }}>
      {/* File Tree Pane */}
      <div
        style={{
          width: 240,
          flexShrink: 0,
          borderRight: "1px solid var(--border)",
          background: "var(--bg-1)",
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "8px 10px",
            borderBottom: "1px solid var(--border)",
            fontSize: 11,
            fontWeight: 600,
            color: "var(--text-2)",
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {projectName}
          </span>
          <button className="btn btn-sm" onClick={() => void loadDir("")} title="Refresh file tree">
            <RefreshCw size={10} />
          </button>
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: 6 }}>{renderNodes("", 0)}</div>
      </div>

      {/* Code Viewer Pane */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
        {!selectedFile ? (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-2)", fontSize: 12 }}>
            {loadingFile ? "Loading file..." : "Select a file from the repo tree to inspect its code."}
          </div>
        ) : (
          <>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "7px 12px",
                borderBottom: "1px solid var(--border)",
                background: "var(--bg-1)",
                gap: 8,
              }}
            >
              <span
                style={{
                  fontSize: 12,
                  fontFamily: "Consolas, monospace",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {selectedFile.relPath}{" "}
                <span style={{ color: "var(--text-2)", fontSize: 10 }}>
                  ({(selectedFile.size / 1024).toFixed(1)} KB{selectedFile.truncated ? " · truncated" : ""})
                </span>
              </span>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                {!selectedFile.isBinary && (
                  <button
                    className="btn btn-sm"
                    onClick={() => void navigator.clipboard.writeText(selectedFile.content).catch(() => {})}
                    title="Copy file contents"
                  >
                    <Copy size={11} /> Copy
                  </button>
                )}
                <button
                  className="btn btn-sm btn-cyan"
                  onClick={() =>
                    onAttachToChat({
                      path: selectedFile.absPath,
                      name: selectedFile.relPath.split("/").pop() || selectedFile.relPath,
                      kind: "file",
                    })
                  }
                  title="Attach this file to Chat"
                >
                  <Paperclip size={11} /> Attach to Chat
                </button>
              </div>
            </div>

            {selectedFile.isBinary ? (
              <div style={{ padding: 20, color: "var(--text-2)", fontSize: 12 }}>
                Binary or large file ({Math.round(selectedFile.size / 1024)} KB) — preview skipped.
              </div>
            ) : (
              <div
                style={{
                  flex: 1,
                  overflow: "auto",
                  background: "var(--bg-0)",
                  fontFamily: "Consolas, 'Cascadia Code', monospace",
                  fontSize: 12,
                  lineHeight: 1.55,
                  padding: "10px 0",
                }}
              >
                {lines.map((line, i) => (
                  <div key={i} style={{ display: "flex", padding: "0 12px" }}>
                    <span
                      style={{
                        width: 42,
                        flexShrink: 0,
                        textAlign: "right",
                        paddingRight: 12,
                        color: "var(--text-2)",
                        userSelect: "none",
                        opacity: 0.6,
                      }}
                    >
                      {i + 1}
                    </span>
                    <span style={{ whiteSpace: "pre", color: "var(--text-0)" }}>{line || " "}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
