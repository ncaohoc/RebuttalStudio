import React from "react";
import { EyeOff, FileText, FolderOpen, Share2, Wrench } from "lucide-react";
import type { AttachmentInfo, CanonicalEvent, DebateTurn } from "@rebuttal/shared";
import { api } from "../api";
import { Avatar } from "./Avatar";
import { MarkdownView } from "./MarkdownView";
import { QuestionCard } from "./QuestionCard";

interface Props {
  event: CanonicalEvent;
  agentColor?: string;
  avatar?: number;
  continued: boolean; // follows another message by the same sender
  onToggleVisibility: () => void;
  onOpenFile: (file: AttachmentInfo) => void;
  answered: boolean; // the user already replied to its questions
  onAnswer: (content: string) => Promise<void>;
}

const MAX_CHIPS = 4;

function debateLabel({ phase, round }: DebateTurn): string {
  return phase === "opening" ? "Opening" : phase === "rebuttal" ? `Rebuttal ${round}` : "Conclusion";
}

const formatTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Maps a link target in a reply to one of the files the server confirmed can be previewed. */
function findFile(files: AttachmentInfo[], href: string): AttachmentInfo | undefined {
  let target = href.replace(/#.*$/, "").replace(/(\.\w+):\d+(:\d+)?$/, "$1");
  try {
    target = decodeURI(target);
  } catch {
    // keep the raw text when it is not URL-encoded
  }
  const normalize = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const wanted = normalize(target.replace(/^file:\/+/i, "").replace(/^(\.{1,2}[\\/])+/, ""));
  return files.find((f) => normalize(f.path) === wanted || normalize(f.path).endsWith(`/${wanted}`));
}

const FileStrip: React.FC<{
  files: AttachmentInfo[];
  sessionId: string;
  onOpenFile: (file: AttachmentInfo) => void;
  fromUser?: boolean;
}> = ({ files, sessionId, onOpenFile, fromUser }) => {
  // Files the user attached may lie outside the workspace, where only their embedded preview is available
  const canShow = (f: AttachmentInfo) => Boolean(f.isImage && (f.previewDataUrl || !fromUser));
  const images = files.filter(canShow);
  const others = files.filter((f) => !canShow(f));
  const chips = others.map((f) => {
    const icon = f.kind === "folder" ? <FolderOpen size={12} /> : <FileText size={12} />;
    return fromUser ? (
      <span key={f.path} className="file-chip" title={f.path}>
        {icon} {f.name}
      </span>
    ) : (
      <button key={f.path} type="button" className="file-chip" title={`Open ${f.path}`} onClick={() => onOpenFile(f)}>
        {icon} {f.name}
      </button>
    );
  });
  return (
    <div className="file-strip">
      {chips.length > MAX_CHIPS ? (
        <details className="disclosure">
          <summary>{chips.length} files</summary>
          <div className="file-chips">{chips}</div>
        </details>
      ) : (
        chips.length > 0 && <div className="file-chips">{chips}</div>
      )}
      {images.length > 0 && (
        <div className="file-thumbs">
          {images.map((f) => (
            <button
              key={f.path}
              type="button"
              className="file-thumb"
              title={f.name}
              aria-label={`Open ${f.name}`}
              onClick={() => onOpenFile(f)}
            >
              <img src={f.previewDataUrl ?? api.rawFileUrl(sessionId, f.path)} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

/** One entry of the group chat: the user's messages sit on the right, agents on the left. */
export const EventCard: React.FC<Props> = ({
  event,
  agentColor,
  avatar,
  continued,
  onToggleVisibility,
  onOpenFile,
  answered,
  onAnswer,
}) => {
  if (event.type === "checkpoint_summary") {
    return (
      <details className="chat-activity">
        <summary>Conversation summarized. Agents continue from this summary instead of the messages above.</summary>
        <div className="chat-note">
          <MarkdownView content={event.content} />
        </div>
      </details>
    );
  }

  if (event.actorId === "system") {
    return (
      <div className={`chat-note ${event.content.startsWith("⚠") ? "warning" : ""}`}>
        <MarkdownView content={event.content} />
      </div>
    );
  }

  if (event.type === "tool_result" || event.type === "tool_call") {
    return (
      <details className="chat-activity">
        <summary>
          <Wrench size={12} /> {event.actorName} used {event.metadata?.toolName ?? "a tool"}
        </summary>
        <pre className="code-block">{event.content}</pre>
      </details>
    );
  }

  const isUser = event.actorId === "user";
  const isPrivate = event.visibility === "private";
  const usage = event.metadata?.usage;
  const attachments = event.metadata?.attachments ?? [];
  const outputFiles = event.metadata?.outputFiles ?? [];
  const questions = event.metadata?.questions ?? [];
  // A reply without text of its own repeats the questions, which the form already shows
  const onlyQuestions = questions.length > 0 && event.content === questions.map((q) => q.question).join("\n");

  return (
    <article className={`chat-message ${isUser ? "user" : ""} ${continued ? "continued" : ""}`}>
      {!isUser && (continued ? <span className="avatar-gap" /> : <Avatar name={event.actorName} color={agentColor} avatar={avatar} />)}
      <div className="chat-body">
        <header className="chat-header">
          {!isUser && !continued && <strong>{event.actorName}</strong>}
          {isPrivate && <span className="badge badge-private">Private</span>}
          {event.metadata?.debate && (
            <span className={`badge ${event.metadata.debate.phase === "conclusion" ? "badge-shared" : "badge-cli"}`}>
              {debateLabel(event.metadata.debate)}
            </span>
          )}
          {event.metadata?.worktreeBranch && (
            <span className="badge badge-cli" title="Git branch holding this agent's edits until you merge it">
              {event.metadata.worktreeBranch}
            </span>
          )}
          <time dateTime={event.timestamp}>{formatTime(event.timestamp)}</time>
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
        {!onlyQuestions && (
          <div className={`chat-bubble ${isPrivate ? "private" : ""}`}>
            {attachments.length > 0 && (
              <FileStrip files={attachments} sessionId={event.sessionId} onOpenFile={onOpenFile} fromUser />
            )}
            <MarkdownView
              content={event.content}
              findFile={(href) => findFile(outputFiles, href)}
              onOpenFile={onOpenFile}
            />
          </div>
        )}
        {questions.length > 0 && (
          <QuestionCard agentName={event.actorName} questions={questions} answered={answered} onAnswer={onAnswer} />
        )}
        {outputFiles.length > 0 && (
          <FileStrip files={outputFiles} sessionId={event.sessionId} onOpenFile={onOpenFile} />
        )}
      </div>
    </article>
  );
};
