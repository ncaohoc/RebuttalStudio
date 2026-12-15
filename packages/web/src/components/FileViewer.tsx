import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { AttachmentInfo } from "@hivemind/shared";
import { api } from "../api";
import { MarkdownView } from "./MarkdownView";

interface Props {
  file: AttachmentInfo;
  sessionId: string;
  onClose: () => void;
}

/** Full-size preview of an image or text file from the conversation. */
export const FileViewer: React.FC<Props> = ({ file, sessionId, onClose }) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  useEffect(() => {
    if (file.isImage) return;
    let current = true;
    api
      .readRepoFile(sessionId, file.path)
      .then((res) => {
        if (!current) return;
        if (res.isBinary) setProblem("This file is too large or is not text, so it cannot be shown here.");
        else setText(res.truncated ? `${res.content}\n… (file truncated)` : res.content);
      })
      .catch(() => current && setProblem("This file was moved or deleted."));
    return () => {
      current = false;
    };
  }, [file, sessionId]);

  return (
    <dialog
      ref={dialogRef}
      className="file-viewer"
      aria-label={file.name}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && dialogRef.current?.close()}
    >
      <div className="file-viewer-frame">
        <header>
          <strong>{file.name}</strong>
          <span className="muted" title={file.path}>
            {file.path}
          </span>
          <button
            type="button"
            className="btn btn-ghost"
            aria-label="Close preview"
            onClick={() => dialogRef.current?.close()}
          >
            <X size={16} />
          </button>
        </header>
        <div className="file-viewer-content">
          {problem ? (
            <p className="muted">{problem}</p>
          ) : file.isImage ? (
            <img
              src={file.previewDataUrl ?? api.rawFileUrl(sessionId, file.path)}
              alt={file.name}
              onError={() => setProblem("This image was moved or deleted.")}
            />
          ) : text === null ? (
            <p className="muted">Loading…</p>
          ) : /\.mdx?$/i.test(file.name) ? (
            <MarkdownView content={text} />
          ) : (
            <pre className="code-block">{text}</pre>
          )}
        </div>
      </div>
    </dialog>
  );
};
