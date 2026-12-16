# Agent rooms

Status: approved and built.

## Intent

A session becomes a chat room with its own members. The same agent can join several times with a
different model, effort and role (two Opus, two Gemini...), and each member runs on its own. Roles
keep members from spending tokens on the same work.

Decided by the user: rooms with members, duplicates allowed, model and effort editable per member,
one role per member, **a default lineup set up with the project and editable in each room**.
Everything else below is our proposal.

## Lineups

- A member has: base agent (from the Roster), display name, handle, model, effort, role, optional
  file scopes, and whether it is the lead. At most one lead per lineup.
- Opening a new project shows a setup step for its default lineup, prefilled with one member per
  agent that is ready, the first one as lead. It can be changed later in the project.
- A new room gets a **copy** of the project's lineup. Editing a room changes only that room, and
  editing the project's lineup changes only rooms created afterwards.
- A room can be reset to the project's lineup, or its lineup saved as the project's default.
- Handles are generated (`opus-1`, `opus-2`) and unique within a lineup; they can be edited.
- Changes apply from a member's next run. Removing a member keeps its messages in the room.
- The "Roles & Manager" tab is replaced by a members tab with the room's and the project's lineup.
  The Roster keeps only installation, sign-in and API keys.

## Who answers

- No name: the lead, which splits the work between members by role. Without a lead: the first member.
- `@opus-2`: only that member. `@all`: everyone in the room, with a debate when it is on.

## Tokens

- A delegated member gets only its own task, its role and one line per other member's role, not the
  room's history.
- A member called by name gets the history it has not seen, as today.
- The role text says to leave the other members' areas to them.
- Several members still cost more than one; this only removes the repeated part.

## Models

- Antigravity: the list from `agy models`. Claude Code: suggested aliases. All: free text.
- Effort offers only the levels that CLI accepts (Claude and Antigravity go up to `max`).

## Existing data

- Each project's default lineup is created from its enabled agents, saved roles and manager.
- Existing rooms get that lineup. Members created this way keep the base agent's id, so resumed CLI
  conversations and message authorship still match.

## How

Members are stored per project and per room, and turned into an `AgentConfig` with the member's own
id when a message is dispatched. Conversation cursors, streaming, locks and events are already keyed
by that id. Availability, API keys and account quota keep using the base agent.

## Approaches

1. **Members per room, defaults per project** (chosen): independent lineups, the Roster stays small.
2. Duplicate agents in the Roster: less code, but one shared lineup for every room.
3. Pick the model in the message (`@claude:opus`): quick, but no role or memory per member.

## Not included

Agents joining or leaving a room by themselves, and spending limits per member.
