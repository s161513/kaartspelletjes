import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import {
  KICKED_CLOSE,
  type ChatRecvMsg,
  type JoinedMsg,
  type KickVoteStateMsg,
  type ServerMessage,
} from "@app/shared";
import { RoomManager } from "../server/src/rooms.ts";
import { attachConnection } from "../server/src/handlers.ts";
import { loadGames } from "../server/src/games/loader.ts";
import { voteKickConfig } from "../server/src/voteKick.ts";

class Peer {
  socket: WebSocket;
  queue: ServerMessage[] = [];
  pending = new Set<() => void>();
  closeCode: number | null = null;
  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on("message", (raw) => {
      this.queue.push(JSON.parse(raw.toString()) as ServerMessage);
      for (const check of [...this.pending]) check();
    });
    this.socket.on("close", (code) => {
      this.closeCode = code;
      for (const check of [...this.pending]) check();
    });
  }
  async open() {
    await new Promise<void>((resolve, reject) => {
      this.socket.once("open", resolve);
      this.socket.once("error", reject);
    });
    return this;
  }
  send(msg: object) { this.socket.send(JSON.stringify(msg)); }
  say(text: string) { this.send({ type: "chat", text }); }
  wait(predicate: (m: ServerMessage) => boolean, timeoutMs = 3000): Promise<ServerMessage> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const i = this.queue.findIndex(predicate);
        if (i >= 0) { const m = this.queue.splice(i, 1)[0]; clearTimeout(timer); this.pending.delete(check); resolve(m); }
      };
      const timer = setTimeout(() => { this.pending.delete(check); reject(Error("Timed out")); }, timeoutMs);
      this.pending.add(check); check();
    });
  }
  /** Next vote-kick line (🗳️) containing `part`. */
  vote(part: string) {
    return this.wait((m) => m.type === "chat" && m.from === "🗳️" && m.text.includes(part)) as Promise<ChatRecvMsg>;
  }
  /** Next vote state where `pred` holds. */
  voteState(pred: (v: NonNullable<KickVoteStateMsg["vote"]>) => boolean) {
    return this.wait((m) => m.type === "kickVoteState" && !!m.vote && pred(m.vote)) as Promise<KickVoteStateMsg>;
  }
  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => { this.socket.once("close", () => resolve()); this.socket.close(); });
  }
}

/** A room with a host H and players A, B (and more if asked). */
async function setup(extra: string[] = []) {
  await loadGames();
  const manager = new RoomManager();
  const http = createServer();
  const wss = new WebSocketServer({ server: http, path: "/ws" });
  wss.on("connection", (ws) => attachConnection(ws, manager));
  await new Promise<void>((r) => http.listen(0, r));
  const url = `ws://localhost:${(http.address() as AddressInfo).port}/ws`;
  const peer = () => new Peer(url).open();

  const H = await peer();
  H.send({ type: "create", nickname: "Host" });
  const { roomCode } = (await H.wait((m) => m.type === "joined")) as JoinedMsg;
  const seat = async (name: string) => {
    const p = await peer();
    p.send({ type: "join", nickname: name, roomCode });
    await p.wait((m) => m.type === "joined");
    return p;
  };
  const A = await seat("Anna");
  const B = await seat("Bob");
  const others = await Promise.all(extra.map(seat));
  const stop = async () => {
    manager.dispose();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => http.close(() => r())));
  };
  return { manager, roomCode, H, A, B, others, stop };
}

test("a majority vote kicks someone: they are told and their socket is closed", async () => {
  const { H, A, B, stop } = await setup();
  try {
    A.say("/vote-kick bob");
    await H.vote("Anna started a vote to kick Bob");
    H.say("1"); // A + H = 2 of the 2 voters (Bob can't vote on himself)
    await H.vote("Vote passed");
    const kicked = await B.wait((m) => m.type === "error" && m.code === "kicked");
    assert.ok(kicked);
    await B.wait(() => B.closeCode !== null);
    assert.equal(B.closeCode, KICKED_CLOSE);
    await A.wait((m) => m.type === "chat" && m.text === "Bob was kicked by vote");
  } finally {
    await stop();
  }
});

test("the host vetoes with 2; votes are not posted as normal chat", async () => {
  const { H, A, B, stop } = await setup(["Cleo"]);
  try {
    A.say("/vote-kick Bob");
    await H.vote("started a vote");
    H.say("2");
    await A.vote("The host vetoed the vote: Bob stays.");
    assert.equal(B.closeCode, null);
    assert.ok(!A.queue.some((m) => m.type === "chat" && m.text === "2"), "the vote itself is not chat");
    // With no vote running, "1" is just a chat message again.
    A.say("1");
    await H.wait((m) => m.type === "chat" && m.from === "Anna" && m.text === "1");
  } finally {
    await stop();
  }
});

test("one vote each, no kicking the host or yourself, and a cooldown per starter", async () => {
  const { H, A, B, others: [C], stop } = await setup(["Cleo"]);
  try {
    A.say("/vote-kick Host");
    await A.vote("The host can't be vote-kicked.");
    A.say("/vote-kick Anna");
    await A.vote("can't vote to kick yourself");
    A.say("/vote-kick nobody");
    await A.vote('Nobody called "nobody"');

    A.say("/vote-kick Bob"); // voters H, A, C: 2 yes needed
    await C.vote("started a vote");
    A.say("1");
    await A.vote("You already voted.");
    B.say("2");
    await B.vote("can't vote on your own kick");
    C.say("2");
    await H.voteState((v) => v.yes === 1 && v.no === 1);

    C.say("/vote-kick Anna");
    await C.vote("already running");
    H.say("/veto");
    await A.vote("The host vetoed");

    A.say("/vote-kick Cleo");
    await A.vote("You can start another vote-kick in 3:00");
    C.say("/vote-kick Bob"); // Cleo's own cooldown is separate
    await H.vote("Cleo started a vote to kick Bob");
  } finally {
    await stop();
  }
});

test("Yes / No buttons: everyone sees the anonymous counts and their own vote", async () => {
  const { H, A, B, others: [C], stop } = await setup(["Cleo"]);
  try {
    A.say("/vote-kick Bob"); // voters H, A, C: 2 yes needed
    const start = await B.voteState((v) => v.yes === 1);
    assert.equal(start.vote!.targetName, "Bob");
    assert.equal(start.vote!.canVote, false, "Bob can't vote on himself");
    assert.equal(start.vote!.needed, 2);
    assert.ok(start.vote!.remainingMs > 4 * 60_000, "open for 5 minutes");
    const forAnna = await A.voteState(() => true);
    assert.equal(forAnna.vote!.myVote, "yes", "the starter voted yes");
    const forHost = await H.voteState(() => true);
    assert.equal(forHost.vote!.isHost, true);
    assert.equal(forHost.vote!.canVote, true);

    C.send({ type: "kickVote", yes: false });
    const after = await C.voteState((v) => v.no === 1);
    assert.equal(after.vote!.myVote, "no");
    assert.ok(!JSON.stringify(after).includes("Cleo"), "no names of voters, just counts");
    C.send({ type: "kickVote", yes: true });
    await C.vote("You already voted.");

    H.send({ type: "kickVote", yes: true }); // 2 yes: Bob is kicked
    await A.vote("Vote passed (2 yes · 1 no)");
    await A.wait((m) => m.type === "kickVoteState" && m.vote === null);
    await B.wait((m) => m.type === "error" && m.code === "kicked");
  } finally {
    await stop();
  }
});

test("a vote without a majority fails when time runs out", async () => {
  const before = voteKickConfig.durationMs;
  voteKickConfig.durationMs = 150;
  const { H, A, B, others: [C], stop } = await setup(["Cleo"]);
  try {
    A.say("/vote-kick Bob");
    await H.vote("started a vote");
    await H.vote("Vote failed (1 yes · 0 no): Bob stays.");
    assert.equal(B.closeCode, null);
    void C;
  } finally {
    voteKickConfig.durationMs = before;
    await stop();
  }
});
