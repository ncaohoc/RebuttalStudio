import React, { useEffect, useState } from "react";
import type { AgentConfig, RoomMember } from "@rebuttal/shared";
import { api, type LineupKind } from "../api";
import { LineupEditor } from "./LineupEditor";

interface PaneProps {
  kind: LineupKind;
  id: string;
  projectId: string;
  agents: AgentConfig[];
  readyAgents: AgentConfig[];
  onRoomSaved: (members: RoomMember[]) => void;
  notify: (message: string) => void;
}

const LineupPane: React.FC<PaneProps> = ({ kind, id, projectId, agents, readyAgents, onRoomSaved, notify }) => {
  const [saved, setSaved] = useState<RoomMember[] | null>(null);
  const [draft, setDraft] = useState<RoomMember[]>([]);
  const [busy, setBusy] = useState(false);
  const isRoom = kind === "sessions";

  useEffect(() => {
    let current = true;
    api
      .getLineup(kind, id)
      .then(({ members }) => {
        if (!current) return;
        setSaved(members);
        setDraft(members);
      })
      .catch((err) => notify(`Members not loaded: ${String(err)}`));
    return () => {
      current = false;
    };
  }, [kind, id]);

  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    try {
      notify(await action());
    } catch (err: unknown) {
      notify(`Members not saved: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const save = async (members: RoomMember[]) => {
    const result = await api.saveLineup(kind, id, members);
    setSaved(result.members);
    setDraft(result.members);
    if (isRoom) onRoomSaved(result.members);
    return result.members;
  };

  if (!saved) return <div className="muted">Loading members…</div>;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  return (
    <>
      <div className="muted">
        {isRoom
          ? "Who is in this room. Changes stay in this room and apply from each member's next reply."
          : "Every new room in this project starts with these members. Rooms you already have stay as they are."}
      </div>
      <LineupEditor members={draft} agents={agents} readyAgents={readyAgents} onChange={setDraft} />
      <div className="lineup-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={!dirty || busy}
          onClick={() =>
            void run(async () => {
              await save(draft);
              return isRoom ? "Saved this room's members." : "Saved the project's default members.";
            })
          }
        >
          Save changes
        </button>
        {dirty && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setDraft(saved)}>
            Discard
          </button>
        )}
        {isRoom && projectId && (
          <>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await save((await api.getLineup("projects", projectId)).members);
                  return "This room now has the project's default members.";
                })
              }
            >
              Use project default
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.saveLineup("projects", projectId, await save(draft));
                  return "New rooms in this project will start with these members.";
                })
              }
            >
              Save as project default
            </button>
          </>
        )}
      </div>
    </>
  );
};

interface Props {
  sessionId: string;
  projectId: string;
  agents: AgentConfig[];
  readyAgents: AgentConfig[];
  onRoomSaved: (members: RoomMember[]) => void;
  notify: (message: string) => void;
}

/** Members of the open room, and the lineup that new rooms of its project start with. */
export const MembersTab: React.FC<Props> = ({ sessionId, projectId, ...rest }) => {
  const [kind, setKind] = useState<LineupKind>("sessions");
  const id = kind === "sessions" ? sessionId : projectId;
  return (
    <div className="members-tab">
      <div className="driver-toggle">
        {(["sessions", "projects"] as const).map((k) => (
          <button
            key={k}
            type="button"
            className={kind === k ? "active-cli" : ""}
            aria-pressed={kind === k}
            onClick={() => setKind(k)}
          >
            {k === "sessions" ? "This room" : "Project default"}
          </button>
        ))}
      </div>
      <LineupPane key={`${kind}:${id}`} kind={kind} id={id} projectId={projectId} {...rest} />
    </div>
  );
};
