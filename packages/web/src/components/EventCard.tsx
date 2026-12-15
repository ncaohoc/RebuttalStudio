import React from "react";
import { EyeOff, FileText, FolderOpen, Share2 } from "lucide-react";
import type { CanonicalEvent } from "@hivemind/shared";
import { MarkdownView } from "./MarkdownView";

interface Props {
  event: CanonicalEvent;
  agentColor?: string;
  onToggleVisibility: () => void;
}

/** One message in the shared thread. "Shared" is the default, so only exceptions are labelled. */
export const EventCard: React.FC<Props> = ({ event, agentColor, onToggleVisibility }) => {
  const isPrivate = event.visibility === "private";
  const usage = event.metadata?.usage;
  const attachments = event.metadata?.attachments ?? [];

  return (
    <article className={`event-card ${event.actorId === "user" ? "user" : ""} ${isPrivate ? "private" : ""}`}>
      <header className="event-header">
        <span className="agent-dot" style={{ background: agentColor ?? "var(--text-2)" }} />
        <strong>{event.actorName}</strong>
        {isPrivate && <span className="badge badge-private">Private</span>}
        {event.type === "checkpoint_summary" && <span className="badge badge-shared">Checkpoint</span>}
        {event.metadata?.worktreeBranch && (
          <span className="badge badge-cli">{event.metadata.worktreeBranch}</span>
        )}
        <div className="event-meta">
          {usage && <span>{(usage.inputTokens + usage.outputTokens).toLocaleString()} tok</span>}
          <span>#{event.seqId}</span>
          <button
            className="btn btn-sm btn-ghost"
            onClick={onToggleVisibility}
            title={
              isPrivate
                ? "Promote to Shared Context so all peer agents can read it"
                : "Make Private so peer agents do not spend tokens reading it"
            }
          >
            {isPrivate ? <Share2 size={12} /> : <EyeOff size={12} />}
            {isPrivate ? "Share" : "Make private"}
          </button>
        </div>
      </header>

      {attachments.length > 0 && (
        <div className="attachment-list">
          {attachments.map((att) =>
            att.previewDataUrl ? (
              <img
                key={att.path}
                className="attachment-thumb"
                src={att.previewDataUrl}
                alt={att.name}
                title={`${att.name}\n${att.path}`}
              />
            ) : (
              <span key={att.path} className="file-chip" title={att.path}>
                {att.kind === "folder" ? <FolderOpen size={12} /> : <FileText size={12} />}
                {att.name}
              </span>
            )
          )}
        </div>
      )}
      <MarkdownView content={event.content} />
    </article>
  );
};
