// Pedal Shop page: a normal ByoTalk chat and call. Nothing here knows that the other side is an AI.
// All text is rendered with textContent, never innerHTML.
import { Chat } from "/sdk/index.js";
import { CallClient } from "/sdk/calls.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

let session = null;
let chat = null;
let calls = null;
let conversation = null;
let call = null;
let typing = false;
let transcript = null; // { after: ISO time, lines }

let errorTimer;
function showError(err) {
  $("error").textContent = err.message ?? String(err);
  $("error").hidden = false;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => ($("error").hidden = true), 8000);
}

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

// ------------------------------------------------------------------ account

async function renderRepairs() {
  const { repairs } = await api("/api/account");
  $("repairs").replaceChildren(
    ...repairs.map((r) => {
      const li = el("li", r.status.startsWith("Ready") ? "ticket ready" : "ticket");
      li.append(el("span", "ticket-id", r.id), el("strong", "ticket-bike", r.bike), el("span", "ticket-work", r.work), el("span", "ticket-status", r.status), el("span", "ticket-price", r.price));
      return li;
    }),
  );
}

// ------------------------------------------------------------------ chat

function render() {
  const list = $("messages");
  const items = conversation.messages.items.map((m) => {
    const mine = m.senderId === session.userId;
    const li = el("li", `${mine ? "mine" : "theirs"} ${m.status}`);
    li.append(el("p", "", m.text ?? ""));
    if (m.status === "failed") {
      const retry = el("button", "retry", "Not sent. Try again");
      retry.type = "button";
      retry.addEventListener("click", () => conversation.retry(m.clientMsgId).catch(showError));
      li.append(retry);
    }
    return { at: m.createdAt, li };
  });
  if (transcript) {
    const li = el("li", "transcript");
    li.append(el("strong", "", "Call with Mia"));
    if (!transcript.lines.length) li.append(el("p", "", "Nothing was said."));
    for (const line of transcript.lines) {
      const p = el("p");
      p.append(el("b", "", line.role === "user" ? "You: " : "Mia: "), line.text, ...(line.interrupted ? [el("i", "", " (interrupted)")] : []));
      li.append(p);
    }
    const at = items.findIndex((i) => Date.parse(i.at) > transcript.after);
    items.splice(at < 0 ? items.length : at, 0, { li });
  }
  if (typing) items.push({ li: el("li", "theirs typing", "Mia is typing") });
  if (!items.length) items.push({ li: el("li", "empty", "Ask when your bike is ready, or book a new repair.") });
  list.replaceChildren(...items.map((i) => i.li));
  list.scrollTop = list.scrollHeight;
}

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("text").value.trim();
  if (!text || !conversation) return;
  $("text").value = "";
  conversation.send({ text }).catch(showError);
});

// ------------------------------------------------------------------ call

function renderCall() {
  const live = call && call.state !== "ended";
  $("call-bar").hidden = !live;
  $("call").hidden = !session?.calls || !!live;
  if (!live) return;
  const mia = call.participants.find((p) => !p.isLocal);
  $("call-state").textContent = call.state === "reconnecting" ? "Reconnecting" : !mia?.audioTrack ? "Calling Mia" : mia.speaking ? "Mia is speaking" : "Mia is listening";
  $("mute").setAttribute("aria-pressed", String(!call.localMedia.micEnabled));
  $("mute").textContent = call.localMedia.micEnabled ? "Mute" : "Unmute";
  if (mia?.audioTrack && $("sound").firstChild?.srcObject?.getAudioTracks()[0] !== mia.audioTrack) {
    const audio = new Audio();
    audio.srcObject = new MediaStream([mia.audioTrack]);
    $("sound").replaceChildren(audio);
    audio.play().catch(showError);
  }
}

$("call").addEventListener("click", async () => {
  $("call").disabled = true;
  try {
    const c = await calls.start(conversation.id, { video: false });
    call = c;
    for (const event of ["participants", "state", "updated", "local", "activeSpeaker"]) c.on(event, renderCall);
    c.on("error", showError);
    c.on("ended", () => void ended(c));
    renderCall();
  } catch (err) {
    showError(err); // for example: the microphone was refused
  } finally {
    $("call").disabled = false;
  }
});
$("mute").addEventListener("click", () => call?.setMicrophoneEnabled(!call.localMedia.micEnabled).catch(showError));
$("hangup").addEventListener("click", () => call?.leave().catch(showError));

async function ended(c) {
  if (call === c) call = null;
  $("sound").replaceChildren();
  renderCall();
  if (c.info.endReason && c.info.endReason !== "completed") return showError(new Error("Mia could not take the call. Please write to her instead."));
  // The backend has the transcript a moment after the call ends.
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const lines = await api(`/api/transcripts/${c.id}`).catch(() => null);
    if (!lines) continue;
    transcript = { after: Date.now(), lines };
    render();
    return renderRepairs();
  }
}

// ------------------------------------------------------------------ start

async function start() {
  session = await api("/api/session").catch(async (err) => {
    if (err.status !== 401) throw err;
    await api("/api/sign-in", { customer: $("customer").value });
    return api("/api/session");
  });
  $("customer").value = session.userId;
  await renderRepairs();
  let first = session.token;
  chat = new Chat({
    env: session.env,
    baseUrl: session.apiUrl,
    realtimeUrl: session.rtUrl,
    // Called again before the token expires.
    token: async () => {
      const token = first ?? (await api("/api/session")).token;
      first = null;
      return token;
    },
  });
  chat.on("connection", (s) => ($("status").textContent = s === "connected" ? "AI assistant" : "Connecting"));
  chat.on("error", showError);
  await chat.connect();
  calls = new CallClient(chat);
  conversation = await chat.conversations.direct(session.agentId);
  conversation.messages.subscribe(render);
  conversation.on("typing", (ids) => {
    typing = ids.includes(session.agentId);
    render();
  });
  conversation.on("message.new", (m) => {
    if (m.senderId === session.userId) return;
    typing = false;
    render();
    conversation.markRead().catch(() => {});
    renderRepairs().catch(showError); // the agent may have booked something
  });
  render();
  renderCall();
  $("text").disabled = $("send").disabled = false;
}

$("customer").addEventListener("change", async (e) => {
  try {
    await api("/api/sign-in", { customer: e.target.value });
    location.reload(); // drops the call, the connection and everything on the page
  } catch (err) {
    showError(err);
  }
});

start().catch(showError);
