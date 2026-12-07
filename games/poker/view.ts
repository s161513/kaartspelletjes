import type { Card, GameContext, GamePage } from "@app/shared";
import { FIRE_STREAK, raiseBounds } from "./logic.js";
import type { PokerState, Seat } from "./types.js";
import { renderCard, renderSlot } from "../_ui/cards.js";
import html from "./view.html?raw";
import "./style.css";

// Poker table renderer. Static layout lives in view.html, all styling in
// style.css; this file fills in the parts that change with every state.

let root: HTMLElement;
const $ = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;

let latest: PokerState | null = null;
/** Card keys already on screen this hand, so only newly dealt cards animate. */
let seenCards = new Set<string>();
let seenHand = 0;
/** Your own hole cards lie face down until you flip them up to peek. */
let peeking = false;

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A card element; animates in only the first time this key is shown this hand. */
function cardEl(card: Card | null, key: string): HTMLElement {
  const isNew = !seenCards.has(key);
  seenCards.add(key);
  return renderCard(card, { isNew });
}

/** A card with a front and a back that can turn over; deals in like cardEl. */
function flipCardEl(card: Card, key: string): HTMLElement {
  const node = el("div", "poker-flip");
  if (!seenCards.has(key)) node.classList.add("is-new");
  seenCards.add(key);
  // The outer element fans and deals in; the inner one turns over in 3D.
  const inner = el("div", "poker-flip-inner");
  inner.append(
    renderCard(card, { className: "poker-flip-front" }),
    renderCard(null, { className: "poker-flip-back" }),
  );
  node.append(inner);
  return node;
}

/** Seat elements by player id, kept between updates so card turns can animate. */
const seatNodes = new Map<string, HTMLElement>();

/** Seat ids -> streak last drawn, so only a streak that just grew bursts into flames. */
const fireSeen = new Map<string, number>();

/** After the hand these cards are face up for everyone: shown down, or shown by choice. */
const isRevealed = (state: PokerState, seat: Seat) =>
  state.phase === "showdown" && (!!seat.showed || !!state.lastResult?.shown[seat.id]);

/**
 * Your own hole cards: click (or Enter/Space) turns them face up to look,
 * again to lay them back down. The flip happens here at once; the peek move
 * lets the other players see that you are looking.
 */
function myHoleEl(seat: Seat, ctx: GameContext): HTMLButtonElement {
  const hole = el("button", "poker-hole poker-hole-peek") as HTMLButtonElement;
  hole.type = "button";
  seat.hole.forEach((card, k) => {
    if (card) hole.append(flipCardEl(card, `${seat.id}-${k}-${card.id}`));
  });
  hole.addEventListener("click", () => {
    const now = latest?.seats.find((s) => s.id === seat.id);
    if (!latest || !now || isRevealed(latest, now)) return;
    peeking = !peeking;
    syncMyHole(hole, false);
    ctx.sendMove({ type: "peek", up: peeking });
  });
  return hole;
}

function syncMyHole(hole: HTMLButtonElement, revealed: boolean): void {
  const up = revealed || peeking;
  hole.classList.toggle("is-up", up);
  hole.disabled = revealed;
  hole.setAttribute("aria-pressed", String(up));
  hole.title = up ? "Lay your cards face down" : "Look at your cards";
  hole.setAttribute("aria-label", hole.title);
}

function chips(amount: number): string {
  return amount.toLocaleString("en-US");
}

const potSize = (s: PokerState) => s.seats.reduce((sum, seat) => sum + seat.totalBet, 0);

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

function renderSeats(state: PokerState, ctx: GameContext): void {
  const seatsEl = $(".poker-seats");
  for (const bet of seatsEl.querySelectorAll(".poker-bet")) bet.remove();
  for (const [id, node] of seatNodes) {
    if (!state.seats.some((s) => s.id === id)) {
      node.remove();
      seatNodes.delete(id);
    }
  }

  // Rotate so this player sits at the bottom centre.
  const n = state.seats.length;
  const me = Math.max(0, state.seats.findIndex((s) => s.id === ctx.playerId));
  const winners = new Set(state.lastResult?.pots.flatMap((p) => p.winners) ?? []);

  state.seats.forEach((seat, i) => {
    const angle = Math.PI / 2 + (((i - me + n) % n) / n) * 2 * Math.PI;
    const x = Math.cos(angle);
    const y = Math.sin(angle);
    const isMe = seat.id === ctx.playerId;
    const revealed = isRevealed(state, seat);
    const streak = seat.streak ?? 0;
    const onFire = streak >= FIRE_STREAK && !seat.out;
    const ignite = onFire && fireSeen.has(seat.id) && streak > fireSeen.get(seat.id)!;
    fireSeen.set(seat.id, streak);

    let node = seatNodes.get(seat.id);
    if (!node) {
      node = el("div", "poker-seat");
      seatNodes.set(seat.id, node);
      seatsEl.append(node);
    }
    node.style.setProperty("--x", x.toFixed(4));
    node.style.setProperty("--y", y.toFixed(4));
    node.classList.toggle("is-me", isMe);
    node.classList.toggle("is-turn", state.toAct === i);
    node.classList.toggle("is-folded", seat.folded && !seat.out);
    node.classList.toggle("is-out", seat.out);
    node.classList.toggle("is-winner", state.phase === "showdown" && winners.has(seat.id));
    node.classList.toggle("is-peeking", !isMe && !!seat.peeking && !seat.out && !revealed);
    node.classList.toggle("is-fire", onFire);
    node.style.setProperty("--poker-heat", String(Math.min(streak, 5)));

    // Keep the same card elements while the cards stay the same, so a turn
    // (yours, or someone else lifting theirs) animates instead of jumping.
    const mine = isMe && seat.hole.length > 0 && seat.hole.every(Boolean);
    const key = `${state.handNumber}|${mine}|${seat.hole.map((c) => c?.id ?? "back").join(",")}`;
    let hole = node.firstElementChild as HTMLElement | null;
    if (!hole || hole.dataset.key !== key) {
      hole = mine ? myHoleEl(seat, ctx) : el("div", "poker-hole");
      if (!mine) {
        seat.hole.forEach((card, k) =>
          hole!.append(cardEl(card, `${seat.id}-${k}-${card ? card.id : "back"}`)),
        );
      }
      hole.dataset.key = key;
      node.replaceChildren(hole);
    } else {
      while (hole.nextSibling) hole.nextSibling.remove();
    }
    if (mine) syncMyHole(hole as HTMLButtonElement, revealed);
    else hole.title = node.classList.contains("is-peeking")
      ? `${ctx.nickname(seat.id)} is looking at their cards`
      : "";

    const name = ctx.nickname(seat.id);
    const plate = el("div", "poker-plate");
    const info = el("div", "poker-info");
    info.append(
      el("div", "poker-name", isMe ? `${name} (you)` : name),
      el("div", "poker-stack", seat.out ? "Out" : chips(seat.chips)),
    );
    plate.append(el("div", "poker-avatar", name.charAt(0).toUpperCase()), info);
    if (i === state.dealer && !seat.out) plate.append(el("span", "poker-dealer", "D"));

    const tag = seatTag(state, seat, i);
    if (onFire) {
      // Flames behind the name plate (the plate's blur would cover them inside it).
      const box = el("div", ignite ? "poker-fire-box is-ignite" : "poker-fire-box");
      const flames = el("span", "poker-flames");
      flames.append(el("i", ""), el("i", ""), el("i", ""));
      const badge = el("span", "poker-fire", `🔥 ${streak}`);
      badge.title = `On fire: won ${streak} hands in a row`;
      plate.append(badge);
      box.append(flames, plate);
      node.append(box);
    } else {
      node.append(plate);
    }
    if (tag) node.append(el("div", `poker-tag poker-tag-${tag.kind}`, tag.text));

    if (seat.bet > 0) {
      const bet = el("div", isMe ? "poker-bet is-me" : "poker-bet");
      bet.style.setProperty("--x", x.toFixed(4));
      bet.style.setProperty("--y", y.toFixed(4));
      bet.append(el("span", "poker-chip"), el("span", "poker-bet-amount", chips(seat.bet)));
      seatsEl.append(bet);
    }
  });
}

function seatTag(
  state: PokerState,
  seat: Seat,
  i: number,
): { kind: string; text: string } | null {
  const shown = state.lastResult?.shown[seat.id];
  if (state.phase === "showdown" && shown) return { kind: "hand", text: shown };
  if (state.phase === "showdown" && seat.showed) {
    return { kind: "show", text: seat.folded ? "Folded · shown" : "Shown" };
  }
  if (seat.out) return null;
  if (seat.folded) return { kind: "fold", text: "Fold" };
  if (seat.allIn) return { kind: "allin", text: "All-in" };
  if (state.phase === "preflop" && !seat.acted) {
    if (i === state.smallBlind) return { kind: "blind", text: "SB" };
    if (i === state.bigBlind) return { kind: "blind", text: "BB" };
  }
  return null;
}

function renderCenter(state: PokerState, ctx: GameContext): void {
  const board = $(".poker-board");
  board.innerHTML = "";
  for (let k = 0; k < 5; k++) {
    const card = state.board[k];
    board.append(card ? cardEl(card, `board-${card.id}`) : renderSlot());
  }

  const pot = potSize(state);
  $(".poker-pot").hidden = pot === 0;
  $(".poker-pot-amount").textContent = `Pot ${chips(pot)}`;

  const banner = $(".poker-banner");
  const result = state.phase === "showdown" ? state.lastResult : null;
  banner.hidden = !result;
  banner.innerHTML = "";
  for (const pot of result?.pots ?? []) {
    if (!result!.uncontested && !pot.handName) continue; // uncalled bet returned
    const names = pot.winners.map((id) => ctx.nickname(id)).join(" & ");
    const verb = pot.winners.length > 1 ? "split" : "wins";
    const how = pot.handName ? ` with ${pot.handName}` : "";
    banner.append(el("div", "poker-banner-line", `${names} ${verb} ${chips(pot.amount)}${how}`));
  }
  const winners = new Set(result?.pots.flatMap((p) => p.winners) ?? []);
  for (const seat of result ? state.seats : []) {
    const streak = seat.streak ?? 0;
    if (streak < FIRE_STREAK || !winners.has(seat.id)) continue;
    banner.append(el("div", "poker-banner-line poker-banner-fire",
      `🔥 ${ctx.nickname(seat.id)} is on fire: ${streak} in a row!`));
  }
}

function renderLog(state: PokerState, ctx: GameContext): void {
  const list = $(".poker-log");
  list.innerHTML = "";
  for (const entry of [...state.log].reverse()) {
    const item = el("li", entry.who ? "" : "poker-log-table");
    if (entry.who) item.append(el("strong", "", `${ctx.nickname(entry.who)} `));
    item.append(entry.text);
    list.append(item);
  }
}

// ---------------------------------------------------------------------------
// Action bar
// ---------------------------------------------------------------------------

/** Current raise-to amount shown in the stepper. */
let raiseTo = 0;

function raiseTarget(preset: string, state: PokerState, seat: Seat): number {
  const { min, max } = raiseBounds(state, seat);
  const toCall = state.currentBet - seat.bet;
  const potAfterCall = potSize(state) + toCall;
  const target =
    preset === "half" ? state.currentBet + Math.round(potAfterCall / 2)
    : preset === "pot" ? state.currentBet + potAfterCall
    : preset === "allin" ? max
    : min;
  return Math.max(min, Math.min(max, target));
}

/** Set the raise amount, snapped to a step of the small blind (or all-in). */
function setRaise(value: number, ctx: GameContext): void {
  const seat = latest?.seats.find((s) => s.id === ctx.playerId);
  if (!latest || !seat) return;
  const { min, max, step } = raiseBounds(latest, seat);
  raiseTo = value >= max ? max : Math.max(min, Math.floor(value / step) * step);

  $(".poker-amount").textContent = chips(raiseTo);
  $<HTMLButtonElement>("[data-step='-1']").disabled = raiseTo <= min;
  $<HTMLButtonElement>("[data-step='1']").disabled = raiseTo >= max;
  const verb = latest.currentBet === 0 ? "Bet" : "Raise to";
  $(".poker-btn-raise").textContent =
    raiseTo === max ? `All-in ${chips(raiseTo)}` : `${verb} ${chips(raiseTo)}`;
}

/** One click on − or +: move a small blind, landing on whole steps. */
function stepRaise(direction: number, ctx: GameContext): void {
  const seat = latest?.seats.find((s) => s.id === ctx.playerId);
  if (!latest || !seat) return;
  const { step } = raiseBounds(latest, seat);
  const onStep = raiseTo % step === 0;
  const next =
    direction > 0 ? Math.floor(raiseTo / step) * step + step
    : onStep ? raiseTo - step
    : Math.floor(raiseTo / step) * step; // from an off-step all-in back to a whole step
  setRaise(next, ctx);
}

function renderActions(state: PokerState, ctx: GameContext): void {
  const actions = $(".poker-actions");
  const seatIndex = state.seats.findIndex((s) => s.id === ctx.playerId);
  const seat = state.seats[seatIndex];
  const showdown = state.phase === "showdown";
  const myTurn = !showdown && seat !== undefined && state.toAct === seatIndex;

  $(".poker-btn-next").hidden = !showdown;
  // After the hand: show your cards if they are still hidden, or keep them to yourself.
  $(".poker-btn-show").hidden =
    !showdown || !seat || seat.hole.length === 0 || isRevealed(state, seat);
  $(".poker-buttons").hidden = showdown;
  $(".poker-raise").hidden = true;
  actions.classList.toggle("is-active", myTurn || showdown);
  if (showdown || !seat) return;

  const toCall = state.currentBet - seat.bet;
  const callBtn = $<HTMLButtonElement>(".poker-btn-call");
  callBtn.textContent =
    toCall <= 0 ? "Check"
    : toCall >= seat.chips ? `Call ${chips(seat.chips)} · all-in`
    : `Call ${chips(toCall)}`;

  const { max } = raiseBounds(state, seat);
  const canRaise = myTurn && !seat.acted && max > state.currentBet;
  for (const btn of actions.querySelectorAll<HTMLButtonElement>(".poker-buttons button")) {
    btn.disabled = !myTurn;
  }
  const raiseBtn = $<HTMLButtonElement>(".poker-btn-raise");
  raiseBtn.disabled = !canRaise;
  if (!canRaise) {
    raiseBtn.textContent = state.currentBet === 0 ? "Bet" : "Raise";
    return;
  }

  $(".poker-raise").hidden = false;
  setRaise(0, ctx); // clamps up to the minimum raise
}

function wireActions(ctx: GameContext): void {
  const send = (move: object) => ctx.sendMove(move);
  $(".poker-btn-fold").addEventListener("click", () => send({ type: "fold" }));
  $(".poker-btn-call").addEventListener("click", () => {
    if (!latest) return;
    const seat = latest.seats.find((s) => s.id === ctx.playerId);
    send({ type: seat && latest.currentBet > seat.bet ? "call" : "check" });
  });
  $(".poker-btn-raise").addEventListener("click", () => send({ type: "raise", to: raiseTo }));
  $(".poker-btn-next").addEventListener("click", () => send({ type: "nextHand" }));
  $(".poker-btn-show").addEventListener("click", () => send({ type: "show" }));

  for (const btn of root.querySelectorAll<HTMLButtonElement>("[data-step]")) {
    const direction = Number(btn.dataset.step);
    // Holding the button keeps stepping; a plain click steps once.
    let hold: number | undefined;
    let repeated = false;
    const stop = () => {
      clearTimeout(hold);
      clearInterval(hold);
    };
    btn.addEventListener("pointerdown", () => {
      repeated = false;
      hold = window.setTimeout(() => {
        hold = window.setInterval(() => {
          repeated = true;
          stepRaise(direction, ctx);
        }, 70);
      }, 350);
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel"]) btn.addEventListener(ev, stop);
    btn.addEventListener("click", () => {
      if (!repeated) stepRaise(direction, ctx);
      repeated = false;
    });
  }

  for (const btn of root.querySelectorAll<HTMLButtonElement>("[data-preset]")) {
    btn.addEventListener("click", () => {
      const seat = latest?.seats.find((s) => s.id === ctx.playerId);
      if (latest && seat) setRaise(raiseTarget(btn.dataset.preset!, latest, seat), ctx);
    });
  }
}

// ---------------------------------------------------------------------------
// GamePage
// ---------------------------------------------------------------------------

function mount(ctx: GameContext): void {
  document.body.classList.add("poker-wide");
  ctx.container.innerHTML = html;
  root = ctx.container.querySelector(".poker")!;
  seatNodes.clear();
  fireSeen.clear();
  wireActions(ctx);
}

function update(state: PokerState, ctx: GameContext): void {
  latest = state;
  if (state.handNumber !== seenHand) {
    seenHand = state.handNumber;
    seenCards = new Set();
    // Every new hand is dealt face down; after a reload, pick up where you were.
    peeking = state.seats.find((s) => s.id === ctx.playerId)?.peeking ?? false;
  }
  renderSeats(state, ctx);
  renderCenter(state, ctx);
  renderActions(state, ctx);
  renderLog(state, ctx);

  const turn = state.toAct === null ? null : state.seats[state.toAct];
  const hand = `Hand #${state.handNumber} · Blinds ${state.blinds.small}/${state.blinds.big}`;
  if (state.phase === "showdown") ctx.setStatus(`${hand} · Finished`);
  else if (turn?.id === ctx.playerId) ctx.setStatus(`${hand} · Your turn`);
  else if (turn) ctx.setStatus(`${hand} · Waiting for ${ctx.nickname(turn.id)}…`);
}

function onGameOver(winner: string | "draw", _state: PokerState, ctx: GameContext): void {
  $(".poker-actions").hidden = true;
  const banner = $(".poker-banner");
  banner.hidden = false;
  banner.prepend(el("div", "poker-banner-title", `🏆 ${ctx.nickname(winner)} wins the game!`));
}

export default { mount, update, onGameOver } satisfies GamePage<PokerState>;
