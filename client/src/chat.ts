import type { KickVotePublic } from "@app/shared";
import type { GameSocket } from "./ws.js";
import { hue } from "./ui.js";

/**
 * Wire a chat log + form to the socket. Shared by the lobby and game pages.
 */
export function setupChat(
  socket: GameSocket,
  logEl: HTMLElement,
  formEl: HTMLFormElement,
  inputEl: HTMLInputElement,
): void {
  socket.on("chat", (msg) => {
    const line = document.createElement("div");
    line.className = "msg";
    const who = document.createElement("span");
    who.className = "who";
    who.style.setProperty("--hue", String(hue(msg.from)));
    who.textContent = `${msg.from}: `;
    line.appendChild(who);
    line.appendChild(document.createTextNode(msg.text));
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
  });

  formEl.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = inputEl.value.trim();
    if (!text) return;
    socket.send({ type: "chat", text });
    inputEl.value = "";
  });

  setupKickVote(socket, formEl);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

/**
 * The running /vote-kick, just above the chat input: who it is about, how long
 * it stays open, and Yes / No buttons with the (anonymous) counts so far.
 */
function setupKickVote(socket: GameSocket, formEl: HTMLFormElement): void {
  const panel = el("div", "kick-vote");
  panel.hidden = true;
  panel.setAttribute("role", "group");
  const title = el("div", "kick-vote-title");
  const time = el("span", "kick-vote-time");
  const buttons = el("div", "kick-vote-buttons");
  const yesBtn = el("button", "kick-vote-yes");
  const noBtn = el("button", "kick-vote-no");
  yesBtn.type = noBtn.type = "button";
  buttons.append(yesBtn, noBtn);
  const note = el("div", "kick-vote-note");
  panel.append(title, buttons, note);
  formEl.before(panel);

  let vote: KickVotePublic | null = null;
  let deadline = 0;
  let ticker: number | undefined;

  const tick = () => {
    const s = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
  };

  const render = () => {
    clearInterval(ticker);
    panel.hidden = !vote;
    if (!vote) return;
    title.replaceChildren(`🗳️ Kick ${vote.targetName}?`, time);
    tick();
    ticker = window.setInterval(tick, 1000);

    yesBtn.textContent = `✔ Yes · ${vote.yes}`;
    noBtn.textContent = `✖ ${vote.isHost ? "No (veto)" : "No"} · ${vote.no}`;
    const voted = vote.myVote !== null;
    yesBtn.disabled = noBtn.disabled = !vote.canVote || voted;
    yesBtn.classList.toggle("is-mine", vote.myVote === "yes");
    noBtn.classList.toggle("is-mine", vote.myVote === "no");

    const need = `${vote.needed} yes needed · started by ${vote.startedBy} · votes are anonymous`;
    note.textContent =
      !vote.canVote // only the target (bots have no page)
        ? `A vote to kick you is running. ${need}`
        : voted
          ? `You voted ${vote.myVote}. ${need}`
          : need;
  };

  socket.on("kickVoteState", (msg) => {
    vote = msg.vote;
    deadline = Date.now() + (vote?.remainingMs ?? 0);
    render();
  });
  yesBtn.addEventListener("click", () => socket.send({ type: "kickVote", yes: true }));
  noBtn.addEventListener("click", () => socket.send({ type: "kickVote", yes: false }));
}
