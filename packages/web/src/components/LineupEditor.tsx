import React, { useEffect, useState } from "react";
import { Crown, Plus, Trash2 } from "lucide-react";
import type { AgentConfig, EffortLevel, ModelOption, RoomMember } from "@hivemind/shared";
import { api } from "../api";
import { Avatar, AVATAR_NAMES } from "./Avatar";
import { effortsOf, newMember, withModel } from "../lineup";

interface MemberProps {
  member: RoomMember;
  agent?: AgentConfig; // undefined: no longer in the Roster
  ready: boolean;
  models: ModelOption[];
  others: RoomMember[];
  onChange: (member: RoomMember) => void;
  onToggleLead: () => void;
  onRemove: () => void;
}

const MemberCard: React.FC<MemberProps> = ({
  member,
  agent,
  ready,
  models,
  others,
  onChange,
  onToggleLead,
  onRemove,
}) => {
  const listed = !member.model || models.some((m) => m.id === member.model);
  const [typing, setTyping] = useState(false);
  const [pickingAvatar, setPickingAvatar] = useState(false);
  // Keeps the text as typed ("src/a, "), since the list drops empty parts
  const [scopes, setScopes] = useState(member.scopes?.join(", ") ?? "");
  const efforts = effortsOf(agent, models.find((m) => m.id === member.model));
  const set = (patch: Partial<RoomMember>) => onChange({ ...member, ...patch });
  const setModel = (model: string) => agent && onChange(withModel(member, model || undefined, agent, models, others));

  return (
    <div className={`agent-card member-card ${member.isLead ? "lead" : ""}`}>
      <div className="member-identity">
        <button
          type="button"
          className="avatar-button"
          aria-label={`Change the avatar of ${member.name}`}
          aria-expanded={pickingAvatar}
          title="Change avatar"
          onClick={() => setPickingAvatar((v) => !v)}
        >
          <Avatar name={member.name} color={member.color || agent?.color} avatar={member.avatar} />
        </button>
        <input
          className="input member-name"
          value={member.name}
          onChange={(e) => set({ name: e.target.value })}
          aria-label="Name"
        />
        <span className="muted">@</span>
        <input
          className="input"
          value={member.handle}
          onChange={(e) => set({ handle: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, "-") })}
          aria-label={`Handle of ${member.name}`}
        />
        <span className={`badge ${ready ? "badge-cli" : "badge-failed"}`}>
          {agent ? `${agent.name}${ready ? "" : " · not ready"}` : "Removed from Roster"}
        </span>
        <button
          type="button"
          className={`btn btn-sm ${member.isLead ? "btn-warn" : "btn-ghost"}`}
          aria-pressed={Boolean(member.isLead)}
          onClick={onToggleLead}
          title="The lead answers messages that name nobody, and splits the work between the others"
        >
          <Crown size={12} /> {member.isLead ? "Lead" : "Make lead"}
        </button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onRemove} aria-label={`Remove ${member.name}`}>
          <Trash2 size={12} />
        </button>
      </div>
      {pickingAvatar && (
        <div className="avatar-picker">
          {AVATAR_NAMES.map((name, i) => (
            <button
              key={name}
              type="button"
              className="avatar-button"
              aria-label={name}
              aria-pressed={member.avatar === i}
              title={name}
              onClick={() => {
                set({ avatar: i });
                setPickingAvatar(false);
              }}
            >
              <Avatar name={name} color={member.color || agent?.color} avatar={i} active={member.avatar === i} />
            </button>
          ))}
        </div>
      )}
      <div className="member-settings">
        <label className="field">
          <span>Model</span>
          {models.length > 0 && listed && !typing ? (
            <select
              value={member.model ?? ""}
              onChange={(e) => (e.target.value === "other" ? setTyping(true) : setModel(e.target.value))}
            >
              <option value="">Agent&apos;s default</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
              <option value="other">Other…</option>
            </select>
          ) : (
            <input
              autoFocus={typing}
              value={member.model ?? ""}
              onChange={(e) => setModel(e.target.value.trim())}
              onBlur={() => setTyping(false)}
              placeholder="Agent's default"
            />
          )}
        </label>
        <label className="field">
          <span>Effort</span>
          <select
            value={member.effort ?? ""}
            disabled={efforts.length === 0}
            title={efforts.length === 0 ? "This agent or model has no effort setting" : undefined}
            onChange={(e) => set({ effort: (e.target.value || undefined) as EffortLevel | undefined })}
          >
            <option value="">Default</option>
            {efforts.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Role</span>
          <input
            value={member.role ?? ""}
            onChange={(e) => set({ role: e.target.value })}
            placeholder="Backend, review, tests…"
          />
        </label>
        <label className="field">
          <span>Files (optional)</span>
          <input
            value={scopes}
            onChange={(e) => {
              setScopes(e.target.value);
              set({ scopes: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) });
            }}
            placeholder="src/api/**"
          />
        </label>
      </div>
    </div>
  );
};

interface Props {
  members: RoomMember[];
  agents: AgentConfig[];
  readyAgents: AgentConfig[];
  onChange: (members: RoomMember[]) => void;
}

export const LineupEditor: React.FC<Props> = ({ members, agents, readyAgents, onChange }) => {
  const [models, setModels] = useState<Record<string, ModelOption[]>>({});
  const readyIds = readyAgents.map((a) => a.id).join();
  useEffect(() => {
    let current = true;
    for (const id of readyIds.split(",").filter(Boolean)) {
      api
        .listModels(id)
        .then((r) => current && setModels((prev) => ({ ...prev, [id]: r.models })))
        .catch(() => {}); // a model can still be typed
    }
    return () => {
      current = false;
    };
  }, [readyIds]);

  return (
    <div className="lineup">
      {members.length === 0 && <div className="muted">No members yet. Add at least one agent to chat.</div>}
      {members.map((member) => (
        <MemberCard
          key={member.id}
          member={member}
          agent={agents.find((a) => a.id === member.agentId)}
          ready={readyAgents.some((a) => a.id === member.agentId)}
          models={models[member.agentId] ?? []}
          others={members.filter((m) => m.id !== member.id)}
          onChange={(next) => onChange(members.map((m) => (m.id === member.id ? next : m)))}
          onToggleLead={() =>
            onChange(members.map((m) => ({ ...m, isLead: m.id === member.id ? !member.isLead : false })))
          }
          onRemove={() => onChange(members.filter((m) => m.id !== member.id))}
        />
      ))}
      <div className="lineup-add">
        <span className="muted">Add an agent (the same one can join several times):</span>
        {readyAgents.map((a) => (
          <button
            key={a.id}
            type="button"
            className="btn btn-sm"
            onClick={() => onChange([...members, newMember(a, members)])}
          >
            <Plus size={11} /> {a.name}
          </button>
        ))}
      </div>
    </div>
  );
};
