import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { Avatar } from "./Avatar";
import { MarkdownView } from "./MarkdownView";

export interface StreamLane {
  runId: string;
  agentId: string;
  agentName: string;
  phase: "thinking" | "working" | "replying";
  activity?: string; // what the agent is doing while working, e.g. "Reading note.txt"
  text: string;
  startedAt: number;
  error?: string;
}

interface Props {
  lane: StreamLane;
  agentColor?: string;
  avatar?: number;
  waitingForApproval: boolean;
  onDismiss: () => void;
}

const PHASE_LABELS = { thinking: "Thinking", working: "Working", replying: "Replying" } as const;

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** An agent that is still running, shown as a participant typing in the group chat. */
export const LiveMessage: React.FC<Props> = ({ lane, agentColor, avatar, waitingForApproval, onDismiss }) => {
  const text = lane.text.split("```rebuttal-ask")[0].trim(); // shown as a form once the reply is complete
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (lane.error) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [lane.error]);

  return (
    <article className="chat-message">
      <Avatar name={lane.agentName} color={agentColor} avatar={avatar} active={!lane.error} />
      <div className="chat-body">
        <header className="chat-header">
          <strong>{lane.agentName}</strong>
          {lane.error && (
            <button type="button" className="btn btn-sm btn-ghost" aria-label="Dismiss error" onClick={onDismiss}>
              <X size={12} />
            </button>
          )}
        </header>
        {text && (
          <div className="chat-bubble">
            <MarkdownView content={text} />
          </div>
        )}
        {lane.error ? (
          <div className="chat-bubble error">{lane.error}</div>
        ) : (
          <div className={`agent-status ${waitingForApproval ? "waiting" : lane.phase}`}>
            <span className="status-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span role="status">{waitingForApproval ? "Waiting for your approval" : PHASE_LABELS[lane.phase]}</span>
            <span className="status-time">{formatElapsed(now - lane.startedAt)}</span>
            {lane.phase === "working" && lane.activity && <span className="status-activity">{lane.activity}</span>}
          </div>
        )}
      </div>
    </article>
  );
};
