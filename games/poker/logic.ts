import { createDeck, secureRandom, shuffle, type Card, type Game } from "@app/shared";
import { bestHand, compareHands } from "./hand.js";
import { buildPots } from "./pots.js";
import type { HandResult, PokerMove, PokerState, Seat } from "./types.js";

// Texas Hold'em No-Limit. One game = a whole session of hands; it ends when a
// single player holds all the chips.

export const STARTING_CHIPS = 1000;
export const SMALL_BLIND = 10;
export const BIG_BLIND = 20;
/** Blinds double every this many hands. */
export const HANDS_PER_LEVEL = 10;
const MAX_LOG = 40;
/** How long bots wait after a hand before dealing the next, so players can show. */
export const SHOW_PAUSE_MS = 5000;
/** Wins in a row from which a player is "on fire". */
export const FIRE_STREAK = 2;

const SUIT_SYMBOL: Record<Card["suit"], string> = {
  clubs: "♣", diamonds: "♦", hearts: "♥", spades: "♠",
};
const cardText = (c: Card) => `${c.rank}${SUIT_SYMBOL[c.suit]}`;

// ---------------------------------------------------------------------------
// Seat helpers
// ---------------------------------------------------------------------------

/** Still in the current hand (not busted, not folded). */
const inHand = (s: Seat) => !s.out && !s.folded;
/** Can still make betting decisions this hand. */
const canAct = (s: Seat) => inHand(s) && !s.allIn;

/** First seat index after `from` (wrapping) that matches `pred`, or null. */
function nextSeat(
  state: PokerState,
  from: number,
  pred: (s: Seat) => boolean,
): number | null {
  const n = state.seats.length;
  for (let k = 1; k <= n; k++) {
    const i = (((from + k) % n) + n) % n;
    if (pred(state.seats[i])) return i;
  }
  return null;
}

function log(state: PokerState, who: string | null, text: string): void {
  state.log.push({ who, text });
  if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
}

/** Move up to `amount` chips from a seat into its bet; returns what was paid. */
function pay(seat: Seat, amount: number): number {
  const paid = Math.min(amount, seat.chips);
  seat.chips -= paid;
  seat.bet += paid;
  seat.totalBet += paid;
  if (seat.chips === 0) seat.allIn = true;
  return paid;
}

function deal(state: PokerState, count: number): Card[] {
  return state.deck.splice(state.deck.length - count, count);
}

// ---------------------------------------------------------------------------
// Hand flow
// ---------------------------------------------------------------------------

function startHand(state: PokerState): void {
  // Seat any mid-game joiner with a fresh stack (a rebuy), before the button and
  // blinds are recomputed below. Appended at the end so existing seat indexes
  // (and the persisted dealer index) stay valid.
  if (state.joining.length) {
    for (const id of state.joining) {
      if (!state.seats.some((s) => s.id === id)) {
        state.seats.push({
          id, chips: STARTING_CHIPS, hole: [], bet: 0, totalBet: 0,
          folded: false, allIn: false, out: false, acted: false,
        });
      }
    }
    state.joining = [];
  }

  for (const seat of state.seats) {
    if (seat.chips === 0) seat.out = true;
    Object.assign(seat, {
      hole: [], bet: 0, totalBet: 0, folded: false, allIn: false, acted: false,
      peeking: false, showed: false,
    });
  }

  state.handNumber += 1;
  const level = Math.floor((state.handNumber - 1) / HANDS_PER_LEVEL);
  state.blinds = { small: SMALL_BLIND * 2 ** level, big: BIG_BLIND * 2 ** level };

  const playing = (s: Seat) => !s.out;
  state.dealer = nextSeat(state, state.dealer, playing)!;
  const headsUp = state.seats.filter(playing).length === 2;
  // Heads-up the dealer posts the small blind and acts first preflop.
  state.smallBlind = headsUp ? state.dealer : nextSeat(state, state.dealer, playing)!;
  state.bigBlind = nextSeat(state, state.smallBlind, playing)!;

  state.deck = shuffle(createDeck());
  state.board = [];
  state.phase = "preflop";
  state.lastResult = null;
  for (const seat of state.seats) if (playing(seat)) seat.hole = deal(state, 2);

  log(state, null, `Hand #${state.handNumber} · blinds ${state.blinds.small}/${state.blinds.big}`);
  const sb = state.seats[state.smallBlind];
  const bb = state.seats[state.bigBlind];
  log(state, sb.id, `posts small blind ${pay(sb, state.blinds.small)}`);
  log(state, bb.id, `posts big blind ${pay(bb, state.blinds.big)}`);

  state.currentBet = state.blinds.big;
  state.minRaise = state.blinds.big;
  advance(state, state.bigBlind);
}

/**
 * After an action by seat `from`: end the hand if everyone else folded, start
 * the next street if the betting round is complete, otherwise pass the turn.
 */
function advance(state: PokerState, from: number): void {
  if (state.seats.filter(inHand).length === 1) return winUncontested(state);

  const needsToAct = (s: Seat) => canAct(s) && (!s.acted || s.bet < state.currentBet);
  const actors = state.seats.filter(canAct);
  const lastActorCovered = actors.length === 1 && actors[0].bet >= state.currentBet;

  const next = nextSeat(state, from, needsToAct);
  if (next === null || lastActorCovered) return nextStreet(state);
  state.toAct = next;
}

function nextStreet(state: PokerState): void {
  for (const seat of state.seats) {
    seat.bet = 0;
    seat.acted = false;
  }
  state.currentBet = 0;
  state.minRaise = state.blinds.big;

  // Deal the next street; keep dealing while fewer than two players can bet
  // (everyone else is all-in), which runs out the board to showdown.
  for (;;) {
    if (state.phase === "river") return showdown(state);
    if (state.phase === "preflop") {
      state.phase = "flop";
      state.board.push(...deal(state, 3));
    } else {
      state.phase = state.phase === "flop" ? "turn" : "river";
      state.board.push(...deal(state, 1));
    }
    if (state.seats.filter(canAct).length >= 2) {
      state.toAct = nextSeat(state, state.dealer, canAct);
      return;
    }
  }
}

function finishHand(state: PokerState, result: HandResult): void {
  state.phase = "showdown";
  state.toAct = null;
  state.lastResult = result;
  state.botsWait = true;
  for (const seat of state.seats) {
    seat.bet = 0;
    seat.acted = false;
  }
  state.currentBet = 0;

  // Win streaks: winning a pot (not just getting an uncalled bet back) adds one,
  // any other hand you were dealt into resets it.
  const won = new Set(
    result.pots.filter((p) => p.handName !== null || result.uncontested).flatMap((p) => p.winners),
  );
  for (const seat of state.seats) {
    if (seat.hole.length === 0) continue; // not dealt in this hand
    seat.streak = won.has(seat.id) ? (seat.streak ?? 0) + 1 : 0;
    if (seat.streak >= FIRE_STREAK) log(state, seat.id, `is on fire · ${seat.streak} in a row`);
  }
}

function winUncontested(state: PokerState): void {
  const winner = state.seats.find(inHand)!;
  const amount = state.seats.reduce((sum, s) => sum + s.totalBet, 0);
  winner.chips += amount;
  log(state, winner.id, `wins ${amount}`);
  finishHand(state, {
    pots: [{ amount, winners: [winner.id], handName: null }],
    shown: {},
    uncontested: true,
  });
}

function showdown(state: PokerState): void {
  const hands = new Map(
    state.seats
      .filter(inHand)
      .map((s) => [s.id, bestHand([...(s.hole as Card[]), ...state.board])]),
  );
  const pots = buildPots(
    state.seats.map((s) => ({ id: s.id, amount: s.totalBet, folded: !inHand(s) })),
  );

  // Odd chips go to the first winner left of the button.
  const order = (id: string) => {
    const i = state.seats.findIndex((s) => s.id === id);
    const n = state.seats.length;
    return (i - state.dealer - 1 + n) % n;
  };

  const results = pots.map((pot) => {
    let winners: string[] = [];
    for (const id of pot.eligible) {
      const cmp = winners.length ? compareHands(hands.get(id)!, hands.get(winners[0])!) : 1;
      if (cmp > 0) winners = [id];
      else if (cmp === 0) winners.push(id);
    }
    winners.sort((a, b) => order(a) - order(b));

    const share = Math.floor(pot.amount / winners.length);
    let odd = pot.amount - share * winners.length;
    for (const id of winners) {
      const seat = state.seats.find((s) => s.id === id)!;
      seat.chips += share + (odd > 0 ? 1 : 0);
      odd -= 1;
    }
    // A pot only one player could win is just their uncalled bet coming back.
    const contested = pot.eligible.length > 1;
    const handName = contested ? hands.get(winners[0])!.name : null;
    if (contested) {
      log(state, winners[0], winners.length > 1
        ? `splits ${pot.amount} with ${winners.length - 1} other(s) · ${handName}`
        : `wins ${pot.amount} with ${handName}`);
    }
    return { amount: pot.amount, winners, handName };
  });

  const shown = Object.fromEntries([...hands].map(([id, h]) => [id, h.name]));
  finishHand(state, { pots: results, shown, uncontested: false });
}

// ---------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------

/**
 * Legal raise-to amounts for a seat: from `min` up to `max` (all-in) in steps
 * of the small blind. Going all-in is always allowed, even off-step.
 */
export function raiseBounds(
  state: PokerState,
  seat: Seat,
): { min: number; max: number; step: number } {
  const step = state.blinds.small;
  const max = seat.bet + seat.chips;
  const min = Math.ceil((state.currentBet + state.minRaise) / step) * step;
  return { min: Math.min(min, max), max, step };
}

const poker: Game<PokerState, PokerMove> = {
  init(playerIds) {
    const state: PokerState = {
      seats: playerIds.map((id) => ({
        id,
        chips: STARTING_CHIPS,
        hole: [],
        bet: 0,
        totalBet: 0,
        folded: false,
        allIn: false,
        out: false,
        acted: false,
      })),
      deck: [],
      board: [],
      phase: "preflop",
      dealer: playerIds.length - 1, // startHand moves the button to seat 0
      smallBlind: 0,
      bigBlind: 0,
      toAct: null,
      currentBet: 0,
      minRaise: BIG_BLIND,
      handNumber: 0,
      blinds: { small: SMALL_BLIND, big: BIG_BLIND },
      lastResult: null,
      log: [],
      joining: [],
    };
    startHand(state);
    return state;
  },

  validateMove(state, playerId, raw) {
    const move = raw as Partial<PokerMove> | null;
    const type = move?.type;
    const seatIndex = state.seats.findIndex((s) => s.id === playerId);
    if (seatIndex < 0) return { ok: false, error: "You are not at this table" };

    if (type === "nextHand") {
      if (state.phase !== "showdown") return { ok: false, error: "The hand is still running" };
      return { ok: true, move: { type } };
    }

    if (type === "show") {
      const seat = state.seats[seatIndex];
      if (state.phase !== "showdown") return { ok: false, error: "You can show your cards after the hand" };
      if (seat.hole.length === 0) return { ok: false, error: "You have no cards" };
      if (seat.showed || state.lastResult?.shown[playerId]) {
        return { ok: false, error: "Your cards are already shown" };
      }
      return { ok: true, move: { type } };
    }

    if (type === "peek") {
      const up = (move as { up?: unknown }).up;
      if (typeof up !== "boolean") return { ok: false, error: "Malformed move" };
      const seat = state.seats[seatIndex];
      if (seat.out || seat.hole.length === 0) return { ok: false, error: "You have no cards" };
      return { ok: true, move: { type, up } };
    }

    if (state.toAct !== seatIndex) return { ok: false, error: "Not your turn" };
    const seat = state.seats[seatIndex];
    const toCall = state.currentBet - seat.bet;

    switch (type) {
      case "fold":
        return { ok: true, move: { type } };
      case "check":
        if (toCall > 0) return { ok: false, error: `You need to call ${toCall} or fold` };
        return { ok: true, move: { type } };
      case "call":
        if (toCall <= 0) return { ok: false, error: "Nothing to call — check instead" };
        return { ok: true, move: { type } };
      case "raise": {
        const to = (move as { to?: unknown }).to;
        if (typeof to !== "number" || !Number.isInteger(to)) {
          return { ok: false, error: "Invalid amount" };
        }
        // Having acted already means only a short all-in raised since: no re-raise.
        if (seat.acted) return { ok: false, error: "You can only call or fold" };
        const { min, max, step } = raiseBounds(state, seat);
        if (max <= state.currentBet) return { ok: false, error: "Not enough chips to raise" };
        if (to > max) return { ok: false, error: `You only have ${max}` };
        if (to < min) return { ok: false, error: `Minimum is ${min}` };
        if (to !== max && to % step !== 0) {
          return { ok: false, error: `Bets go up in steps of ${step}` };
        }
        return { ok: true, move: { type, to } };
      }
      default:
        return { ok: false, error: "Malformed move" };
    }
  },

  applyMove(prev, playerId, move) {
    const state = structuredClone(prev);
    if (move.type === "nextHand") {
      startHand(state);
      return state;
    }
    if (move.type === "show") {
      const seat = state.seats.find((s) => s.id === playerId)!;
      seat.showed = true;
      log(state, playerId, `shows ${(seat.hole as Card[]).map(cardText).join(" ")}`);
      return state;
    }
    if (move.type === "peek") {
      // Not an action: no log line, the turn stays where it is.
      state.seats.find((s) => s.id === playerId)!.peeking = move.up;
      return state;
    }

    const i = state.toAct!;
    const seat = state.seats[i];
    switch (move.type) {
      case "fold":
        seat.folded = true;
        log(state, playerId, "folds");
        break;
      case "check":
        log(state, playerId, "checks");
        break;
      case "call": {
        const paid = pay(seat, state.currentBet - seat.bet);
        log(state, playerId, seat.allIn ? `calls ${paid} · all-in` : `calls ${paid}`);
        break;
      }
      case "raise": {
        const raiseBy = move.to - state.currentBet;
        const opening = state.currentBet === 0;
        pay(seat, move.to - seat.bet);
        if (raiseBy >= state.minRaise) {
          // A full raise reopens the betting for everyone else.
          state.minRaise = raiseBy;
          for (const other of state.seats) other.acted = false;
        }
        state.currentBet = move.to;
        const verb = opening ? "bets" : "raises to";
        log(state, playerId, `${verb} ${move.to}${seat.allIn ? " · all-in" : ""}`);
        break;
      }
    }
    seat.acted = true;
    advance(state, i);
    return state;
  },

  result(state) {
    if (state.phase !== "showdown") return { over: false };
    const left = state.seats.filter((s) => s.chips > 0);
    return left.length === 1 ? { over: true, winner: left[0].id } : { over: false };
  },

  // Queue a watcher to be seated (fresh stack) at the next hand.
  addPlayer(state, playerId) {
    const over = state.phase === "showdown" && state.seats.filter((s) => s.chips > 0).length === 1;
    const seated = state.seats.filter((s) => !s.out).length;
    if (over || state.seats.some((s) => s.id === playerId) || state.joining.includes(playerId)
      || seated + state.joining.length >= 8) {
      return state;
    }
    return { ...state, joining: [...state.joining, playerId] };
  },

  // The pause after a hand: when it ends, bots may deal the next one.
  nextUpdateIn(state) {
    return state.phase === "showdown" && state.botsWait ? SHOW_PAUSE_MS : null;
  },

  advance(state) {
    return { ...state, botsWait: false };
  },

  seatedPlayers(state) {
    return state.seats.map((s) => s.id);
  },

  playerLeft(prev, playerId) {
    const state = structuredClone(prev);
    // A watcher who committed to join but hasn't been seated yet: just dequeue.
    if (state.joining.includes(playerId)) {
      state.joining = state.joining.filter((id) => id !== playerId);
      return state;
    }
    const i = state.seats.findIndex((s) => s.id === playerId);
    const seat = state.seats[i];
    if (!seat || seat.out) return state;

    // Their chips leave with them; whatever they already bet stays in the pot.
    const wasInHand = state.phase !== "showdown" && inHand(seat);
    Object.assign(seat, { chips: 0, out: true, folded: true });
    log(state, playerId, "left the table");
    if (wasInHand) {
      if (state.toAct === i) advance(state, i);
      else if (state.seats.filter(inHand).length === 1) winUncontested(state);
    }
    return state;
  },

  playerView(state, playerId) {
    const reveal = (s: Seat) =>
      s.id === playerId ||
      (state.phase === "showdown" &&
        (!!s.showed || (!!state.lastResult && s.id in state.lastResult.shown)));
    return {
      ...state,
      deck: [],
      seats: state.seats.map((s) => (reveal(s) ? s : { ...s, hole: s.hole.map(() => null) })),
    } satisfies PokerState;
  },

  /**
   * Bot: start the next hand after showdown; otherwise check when free,
   * call small bets (with the occasional bluff), fold when the pressure is
   * high, and raise to the minimum now and then when checking is free.
   */
  botMove(state, playerId) {
    // After a hand, wait out the pause so people can choose to show their cards.
    if (state.phase === "showdown") return state.botsWait ? null : { type: "nextHand" };
    const i = state.seats.findIndex((s) => s.id === playerId);
    if (i < 0 || state.toAct !== i) return null;
    const seat = state.seats[i];
    const toCall = state.currentBet - seat.bet;
    const r = secureRandom();
    if (toCall <= 0) {
      if (!seat.acted && r < 0.2) {
        const { min, max } = raiseBounds(state, seat);
        if (max > state.currentBet && min <= max) return { type: "raise", to: min };
      }
      return { type: "check" };
    }
    const pressure = toCall / Math.max(1, seat.chips);
    if (pressure < 0.15 || r < 0.08) return { type: "call" };
    return { type: "fold" };
  },
};

export default poker;
