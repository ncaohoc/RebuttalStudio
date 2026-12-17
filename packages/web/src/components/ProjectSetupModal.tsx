import React, { useState } from "react";
import type { AgentConfig, ProjectInfo, RoomMember } from "@rebuttal/shared";
import { LineupEditor } from "./LineupEditor";

interface Props {
  project: ProjectInfo;
  initialMembers: RoomMember[];
  agents: AgentConfig[];
  readyAgents: AgentConfig[];
  onDone: (members: RoomMember[]) => Promise<void>;
}

/** First step of a new project: who is in its rooms by default. */
export const ProjectSetupModal: React.FC<Props> = ({ project, initialMembers, agents, readyAgents, onDone }) => {
  // Without a lead nobody would split the work
  const [members, setMembers] = useState(() =>
    initialMembers.some((m) => m.isLead) ? initialMembers : initialMembers.map((m, i) => ({ ...m, isLead: i === 0 }))
  );
  const [busy, setBusy] = useState(false);
  return (
    <div className="modal-backdrop">
      <form
        className="modal lineup-modal"
        aria-label={`Set up ${project.name}`}
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          void onDone(members).finally(() => setBusy(false));
        }}
      >
        <strong>Set up {project.name}</strong>
        <div className="muted">
          Choose the default members. Every new room starts with them, and you can change them in each room later.
        </div>
        <LineupEditor members={members} agents={agents} readyAgents={readyAgents} onChange={setMembers} />
        <div className="lineup-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Saving…" : "Start project"}
          </button>
        </div>
      </form>
    </div>
  );
};
