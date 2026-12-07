import type { KickVotePublic } from "@app/shared";
import type { RoomManager, Room, Player } from "./rooms.js";

// Vote-kick from the chat:
//   /vote-kick <name>   start a vote to remove someone (the starter votes yes)
//   Yes / No buttons    shown to everyone while it runs, with the anonymous
//                       counts; typing 1 / 2 in the chat works too
//   No from the host    veto: the kick is stopped at once (also /veto)
// A kick needs yes votes from a majority of the people who may vote: everyone
// connected in the room (players and watchers, not bots) except the target.
// Each person may start a vote once per cooldown; a vote stays open for a
// while and fails if the majority isn't reached by then. One vote each.

/** Mutable so tests can shorten the waits. */
export const voteKickConfig = {
  /** How long before the same person may start another vote. */
  cooldownMs: 3 * 60_000,
  /** How long a vote stays open. */
  durationMs: 5 * 60_000,
};

export interface KickVote {
  targetId: string;
  targetName: string;
  startedBy: string;
  endsAt: number;
  yes: Set<string>;
  no: Set<string>;
  timer: ReturnType<typeof setTimeout>;
}

export interface VoteKickDeps {
  manager: RoomManager;
  /** Remove someone from the room (as if they left) and tell them they were kicked. */
  kick(room: Room, id: string, isSpectator: boolean): void;
}

const FROM = "🗳️";

function say(manager: RoomManager, room: Room, text: string): void {
  manager.broadcast(room, { type: "chat", from: FROM, text, ts: Date.now() });
}

/** Connected humans in the room: seated players (no bots) and watchers. */
function people(room: Room): Player[] {
  return [
    ...[...room.players.values()].filter((p) => !p.isBot),
    ...room.spectators.values(),
  ].filter((p) => p.connected);
}

function voters(room: Room, vote: KickVote): Player[] {
  return people(room).filter((p) => p.id !== vote.targetId);
}

/** Votes of people who may still vote (someone may have left), and how many yes are needed. */
function count(room: Room, vote: KickVote) {
  const ids = new Set(voters(room, vote).map((p) => p.id));
  const yes = [...vote.yes].filter((id) => ids.has(id)).length;
  const no = [...vote.no].filter((id) => ids.has(id)).length;
  // A strict majority of everyone who may vote.
  return { yes, no, open: ids.size - yes - no, needed: Math.floor(ids.size / 2) + 1, ids };
}

/** Send everyone their own view of the running vote (or null when there is none). */
export function sendKickVoteState(manager: RoomManager, room: Room): void {
  const vote = room.kickVote;
  const c = vote ? count(room, vote) : null;
  for (const p of [...room.players.values(), ...room.spectators.values()]) {
    if (!p.connected || !p.ws || p.ws.readyState !== 1) continue;
    const view: KickVotePublic | null = vote && c ? {
      targetId: vote.targetId,
      targetName: vote.targetName,
      startedBy: vote.startedBy,
      yes: c.yes,
      no: c.no,
      needed: c.needed,
      remainingMs: Math.max(0, vote.endsAt - Date.now()),
      myVote: vote.yes.has(p.id) ? "yes" : vote.no.has(p.id) ? "no" : null,
      canVote: c.ids.has(p.id),
      isHost: room.hostId === p.id,
    } : null;
    p.ws.send(JSON.stringify({ type: "kickVoteState", vote: view }));
  }
}

function endVote(manager: RoomManager, room: Room): void {
  clearTimeout(room.kickVote?.timer);
  room.kickVote = undefined;
  sendKickVoteState(manager, room);
}

/** Stop a running vote without telling anyone (the room is going away). */
export function disposeVoteKick(room: Room): void {
  clearTimeout(room.kickVote?.timer);
  room.kickVote = undefined;
}

/** Kick when the majority is reached; stop early when it no longer can be. */
function evaluate(deps: VoteKickDeps, room: Room, vote: KickVote, final: boolean): void {
  const { manager } = deps;
  const seat = manager.findSeat(room, vote.targetId);
  if (!seat) {
    endVote(manager, room);
    say(manager, room, `The vote is over: ${vote.targetName} is no longer here.`);
    return;
  }
  if (room.hostId === vote.targetId) {
    // The old host left and the target took over: the host can't be kicked.
    endVote(manager, room);
    say(manager, room, `The vote is over: ${vote.targetName} is the host now.`);
    return;
  }
  const { yes, no, open, needed } = count(room, vote);
  if (yes >= needed) {
    endVote(manager, room);
    say(manager, room, `Vote passed (${yes} yes · ${no} no): ${vote.targetName} is kicked.`);
    deps.kick(room, vote.targetId, seat.isSpectator);
    return;
  }
  if (final || yes + open < needed) {
    endVote(manager, room);
    say(manager, room, `Vote failed (${yes} yes · ${no} no): ${vote.targetName} stays.`);
    return;
  }
  sendKickVoteState(manager, room);
}

function veto(manager: RoomManager, room: Room, vote: KickVote): void {
  endVote(manager, room);
  say(manager, room, `The host vetoed the vote: ${vote.targetName} stays.`);
}

/** A yes/no vote from a button or a "1"/"2" chat line. `reply` answers the sender only. */
export function castKickVote(
  deps: VoteKickDeps,
  room: Room,
  senderId: string,
  yes: boolean,
  reply: (text: string) => void,
): void {
  const vote = room.kickVote;
  if (!vote) return reply("There is no vote running.");
  if (senderId === vote.targetId) return reply("You can't vote on your own kick.");
  if (!voters(room, vote).some((p) => p.id === senderId)) return reply("You can't vote.");
  if (vote.yes.has(senderId) || vote.no.has(senderId)) return reply("You already voted.");
  if (!yes && room.hostId === senderId) return veto(deps.manager, room, vote);
  (yes ? vote.yes : vote.no).add(senderId);
  evaluate(deps, room, vote, false);
}

function findByName(room: Room, name: string): Player[] {
  const wanted = name.trim().replace(/^@/, "").toLowerCase();
  return [...room.players.values(), ...room.spectators.values()].filter(
    (p) => p.nickname.toLowerCase() === wanted,
  );
}

function formatWait(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Start a vote to kick `name`, if allowed. */
function startVote(
  deps: VoteKickDeps,
  room: Room,
  sender: Player,
  name: string,
  reply: (text: string) => void,
): void {
  const { manager } = deps;
  if (!name) return reply("Usage: /vote-kick <name>");
  if (room.kickVote) return reply(`A vote to kick ${room.kickVote.targetName} is already running.`);
  const matches = findByName(room, name);
  const target = matches[0];
  if (matches.length === 0) return reply(`Nobody called "${name}" is in this room.`);
  if (matches.length > 1) return reply(`More than one "${name}" here; ask them to rename.`);
  if (target.id === sender.id) return reply("You can't vote to kick yourself.");
  if (target.isBot) return reply("Bots can't be vote-kicked; the host can remove them.");
  if (target.id === room.hostId) return reply("The host can't be vote-kicked.");

  room.kickCooldowns ??= new Map();
  const last = room.kickCooldowns.get(sender.id);
  const wait = last === undefined ? 0 : last + voteKickConfig.cooldownMs - Date.now();
  if (wait > 0) return reply(`You can start another vote-kick in ${formatWait(wait)}.`);
  room.kickCooldowns.set(sender.id, Date.now());

  const vote: KickVote = {
    targetId: target.id,
    targetName: target.nickname,
    startedBy: sender.nickname,
    endsAt: Date.now() + voteKickConfig.durationMs,
    yes: new Set([sender.id]),
    no: new Set(),
    timer: setTimeout(() => {
      if (manager.getRoom(room.code) !== room || room.kickVote !== vote) return;
      evaluate(deps, room, vote, true);
    }, voteKickConfig.durationMs),
  };
  room.kickVote = vote;
  const minutes = Math.round(voteKickConfig.durationMs / 60_000);
  say(
    manager,
    room,
    `${sender.nickname} started a vote to kick ${target.nickname}. ` +
      `Vote with the Yes / No buttons (or type 1 / 2); it is open for ${minutes} min. ` +
      `The host can veto with No.`,
  );
  evaluate(deps, room, vote, false);
}

/**
 * Look at a chat line before it is broadcast. Returns true when it was a
 * vote-kick command or a vote, so it must not be posted as a normal message.
 * `reply` answers the sender only.
 */
export function handleVoteKickChat(
  deps: VoteKickDeps,
  room: Room,
  senderId: string,
  text: string,
  reply: (text: string) => void,
): boolean {
  const sender = deps.manager.findSeat(room, senderId)?.seat;
  if (!sender) return false;
  const vote = room.kickVote;

  const command = /^\/(vote-?kick|veto)\b\s*(.*)$/i.exec(text);
  if (command) {
    const [, name, arg] = command;
    if (name.toLowerCase() !== "veto") startVote(deps, room, sender, arg.trim(), reply);
    else if (!vote) reply("There is no vote running.");
    else if (room.hostId !== senderId) reply("Only the host can veto a kick.");
    else veto(deps.manager, room, vote);
    return true;
  }

  // A plain "1" or "2" is a vote while one is running, normal chat otherwise.
  if (!vote || (text !== "1" && text !== "2")) return false;
  castKickVote(deps, room, senderId, text === "1", reply);
  return true;
}
