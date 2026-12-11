// Live demo page. No framework, no storage: the session lives in Better Auth's
// cookie, and everything else comes from GET /demo/state and the last message.

const CAP = 10;
const LINK_BODY = { callbackURL: "/?linked=1", errorCallbackURL: "/?link_error=1" };
const $ = (id) => document.getElementById(id);

const s = {
  loaded: false,
  guest: null,
  link: null,
  messagesLeft: null,
  resetsAt: null,
  hadGuest: false,
  asked: false,
  receipt: false,
  busy: false,
};

// ---------- Network ----------

/** Same-origin JSON call. A body makes it a POST. */
async function api(path, body) {
  const init = { credentials: "same-origin", headers: { accept: "application/json" } };
  if (body !== undefined) {
    init.method = "POST";
    init.headers = { ...init.headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    return { ok: false, status: 0, code: "NETWORK", message: "The demo could not be reached" };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // Not JSON (an HTML error page, an empty body): the status is all there is.
  }
  const err = data?.error && typeof data.error === "object" ? data.error : data;
  return {
    ok: res.ok,
    status: res.status,
    data,
    code: res.ok ? null : String(err?.code ?? `HTTP_${res.status}`),
    message: res.ok ? null : String(err?.message ?? res.statusText ?? "Request failed"),
  };
}

// ---------- Small DOM helpers ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function setBusy(button, busy) {
  button.disabled = busy;
  if (busy) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

const mmss = (secs) => {
  const t = Math.max(0, Math.ceil(secs));
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

// ---------- Notices: say what happened and what to do next ----------

function notice(title, body, action, tone) {
  const box = $("notice");
  box.replaceChildren();
  box.classList.toggle("is-good", tone === "good");
  if (!title) return;
  box.append(el("strong", { text: title }));
  if (body) box.append(typeof body === "string" ? el("p", { text: body }) : body);
  if (action) {
    box.append(
      el("button", {
        type: "button",
        class: "btn btn-primary",
        text: action.label,
        onclick: action.run,
      }),
    );
  }
}

const NOTICES = {
  reset: () =>
    notice(
      "The demo reset",
      "Guests last 30 minutes, then everything they made is deleted, including the link at Anthropic. Start again whenever you like.",
    ),
  notBillable: () =>
    notice(
      "This organization can't be billed",
      "Anthropic refused to bill the Claude organization you linked. Linking needs a Claude Platform organization with API billing set up; subscription-only Pro and Max organizations can't link. Unlink and try an organization with API billing.",
      { label: "Unlink Claude", run: unlink },
    ),
  spend: () =>
    notice(
      "Your organization hit its spend limit",
      "Anthropic stopped this request because your Claude organization reached its spend limit. An admin can raise the limit in the Claude Console. This message didn't count against your 10.",
    ),
  out: () =>
    notice(
      `That's all ${CAP} messages for this guest`,
      "Each guest gets ten. The demo resets when the timer at the top runs out, and then you can start again.",
    ),
  tooManyGuests: () =>
    notice(
      "Too many demo guests from your network",
      "The demo allows five guests per network each hour. Try again in an hour.",
    ),
  rateLimited: () => notice("Too many tries", "Wait a minute, then start the demo again."),
  linkError: (code) => {
    if (code === "LINK_DENIED")
      return notice(
        "Nothing was linked",
        "You declined on Anthropic's page. Link Claude again whenever you're ready.",
      );
    if (code === "LINK_STATE_INVALID")
      return notice(
        "That link request expired",
        "Approval took too long or was already used. Link Claude again.",
      );
    if (code === "NOT_BILLABLE" || code === "BILLING_NOT_AUTHORIZED") return NOTICES.notBillable();
    return notice(
      "Linking didn't finish",
      el(
        "p",
        {},
        "Anthropic's page sent you back with ",
        el("code", { text: code || "an error" }),
        ". Try Link Claude again.",
      ),
    );
  },
  unavailable: () =>
    notice(
      "Claude didn't answer",
      "Anthropic is busy or unreachable. Try again in a moment; this message didn't count.",
    ),
  plain: (r) =>
    r.code === "ANTHROPIC_CONFIG_ERROR"
      ? notice(
          "The demo isn't fully set up yet",
          el(
            "p",
            {},
            "Its connection to Anthropic is still being configured. Try again later (",
            el("code", { text: r.code }),
            ").",
          ),
        )
      : notice("That didn't work", el("p", {}, el("code", { text: r.code }), `: ${r.message}`)),
};

// ---------- State ----------

async function refresh() {
  const r = await api("/demo/state");
  if (!r.ok) {
    // Before the first answer there is no view to fall back on: offer a retry.
    notice(
      "The demo didn't load",
      el("p", {}, el("code", { text: r.code }), `: ${r.message}`),
      s.loaded ? null : { label: "Try again", run: refresh },
    );
    return;
  }
  const d = r.data;
  s.loaded = true;
  if (!d.guest) {
    if (s.hadGuest) NOTICES.reset();
    Object.assign(s, {
      guest: null,
      link: null,
      messagesLeft: null,
      resetsAt: null,
      asked: false,
      receipt: false,
      hadGuest: false,
    });
    clearConversation();
  } else {
    if (s.guest && s.guest.id !== d.guest.id) clearConversation();
    s.guest = d.guest;
    s.hadGuest = true;
    s.link = d.link;
    s.messagesLeft = d.messagesLeft;
    s.resetsAt = Date.now() + d.resetsInSeconds * 1000;
    if (d.messagesLeft < CAP) s.asked = true;
  }
  render();
  return d;
}

const linked = () => s.link?.status === "linked";

function render() {
  const view = !s.loaded ? "loading" : !s.guest ? "start" : !linked() ? "link" : "chat";
  for (const v of ["loading", "start", "link", "chat"]) $(`view-${v}`).hidden = v !== view;

  // Who is signed in.
  const who = $("who");
  who.hidden = !s.guest;
  who.textContent = linked() ? "Guest, Claude linked" : "Guest, not linked";
  who.classList.toggle("is-linked", linked());

  // Link view copy depends on why there is no link.
  const status = s.link?.status;
  const relink = {
    unlinked: [
      "Link Claude again",
      "You unlinked, so nothing is billed to your organization now. Link again to keep chatting.",
    ],
    needs_relink: [
      "Link Claude again",
      "Anthropic no longer accepts this link. Link again to keep chatting.",
    ],
    suspended: [
      "This link is suspended",
      "Anthropic suspended billing for this link. Link again, or try another organization.",
    ],
  }[status];
  $("link-title").textContent = relink ? relink[0] : "Link your Claude organization";
  $("link-copy").textContent = relink
    ? relink[1]
    : "You approve on Anthropic's own page. When you come back, this guest's Claude usage is billed to your organization, not to the demo.";
  $("link-btn").textContent = relink ? "Link Claude again" : "Link Claude";

  // Messages left.
  const left = s.messagesLeft ?? CAP;
  const counter = $("counter");
  counter.replaceChildren(el("strong", { text: String(left) }), ` of ${CAP} messages left`);
  const out = left <= 0;
  for (const b of document.querySelectorAll(".chip")) b.disabled = out || s.busy;
  $("prompt").disabled = out || s.busy;
  $("send-btn").disabled = out || s.busy;

  renderSteps();
  tick();
}

function renderSteps() {
  const done = {
    guest: !!s.guest,
    link: !!s.guest && linked(),
    ask: !!s.guest && s.asked,
    receipt: !!s.guest && s.receipt,
  };
  const order = ["guest", "link", "ask", "receipt"];
  const current = order.find((k) => !done[k]);
  let run = 0;
  for (const k of order) {
    if (!done[k]) break;
    run++;
  }
  $("steps").style.setProperty("--done", String(Math.min(run, 3)));
  for (const li of document.querySelectorAll(".step")) {
    const k = li.dataset.step;
    li.classList.toggle("is-done", done[k]);
    li.classList.toggle("is-current", k === current);
    if (k === current) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
    li.querySelector(".step-status").textContent = done[k]
      ? "(done)"
      : k === current
        ? "(current step)"
        : "";
  }
}

// ---------- The reset countdown ----------

let refreshedAtZero = false;
function tick() {
  const pill = $("reset-pill");
  if (!s.guest || s.resetsAt == null) {
    pill.hidden = true;
    return;
  }
  pill.hidden = false;
  const secs = (s.resetsAt - Date.now()) / 1000;
  $("reset-clock").textContent = mmss(secs);
  pill.classList.toggle("is-low", secs <= 120);
  // The sweep runs every 5 minutes, so a guest can outlive its timer a little.
  if (secs <= 0 && !refreshedAtZero) {
    refreshedAtZero = true;
    setTimeout(() => {
      refreshedAtZero = false;
      refresh();
    }, 30_000);
  }
}
setInterval(tick, 1000);

// ---------- Actions ----------

async function start() {
  const btn = $("start-btn");
  setBusy(btn, true);
  notice(null);
  const r = await api("/api/auth/sign-in/anonymous", {});
  setBusy(btn, false);
  if (!r.ok) {
    if (r.code === "TOO_MANY_GUESTS") NOTICES.tooManyGuests();
    else if (r.status === 429) NOTICES.rateLimited();
    else NOTICES.plain(r);
    return;
  }
  await refresh();
  if (s.guest) $("link-btn").focus();
}

async function link() {
  const btn = $("link-btn");
  setBusy(btn, true);
  notice(null);
  const r = await api("/api/auth/claude-billing/link", LINK_BODY);
  if (r.ok && typeof r.data?.url === "string") {
    location.assign(r.data.url);
    return;
  }
  setBusy(btn, false);
  if (r.status === 401) {
    s.hadGuest = true;
    await refresh();
  } else NOTICES.plain(r);
}

async function unlink() {
  const btn = $("unlink-btn");
  setBusy(btn, true);
  const r = await api("/api/auth/claude-billing/unlink", {});
  setBusy(btn, false);
  if (!r.ok) {
    NOTICES.plain(r);
    return;
  }
  notice(
    "Unlinked",
    "Your organization is no longer billed for this guest, and the demo's access at Anthropic is revoked.",
    null,
    "good",
  );
  await refresh();
  $("link-btn").focus();
}

/** A new or deleted guest: empty the chat, the inspector and the receipt. */
function clearConversation() {
  $("chat-log").replaceChildren($("chat-empty"));
  $("chat-empty").hidden = false;
  $("req-empty").hidden = false;
  $("req").hidden = true;
  $("receipt").hidden = true;
  $("slot-hint").hidden = false;
}

function bubble(who, text) {
  $("chat-empty").hidden = true;
  const node =
    who === "user"
      ? el("p", { class: "msg msg-user", text })
      : el(
          "p",
          { class: "msg msg-claude" },
          el("span", { class: "who-said", text: "Claude" }),
          text,
        );
  $("chat-log").append(node);
  node.scrollIntoView({
    block: "nearest",
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
  });
  return node;
}

async function send(prompt) {
  prompt = prompt.trim();
  if (!prompt || s.busy) return;
  s.busy = true;
  notice(null);
  render();
  $("prompt").value = "";
  const mine = bubble("user", prompt);
  const pending = el("p", { class: "msg msg-claude msg-pending", text: "Claude is writing" });
  $("chat-log").append(pending);

  const r = await api("/demo/message", { prompt });
  pending.remove();
  s.busy = false;

  if (r.ok) {
    bubble("claude", r.data.reply || "(an empty reply)");
    s.asked = true;
    s.messagesLeft = r.data.messagesLeft;
    showRequest(r.data.inspector, r.data.usage);
    if (s.messagesLeft <= 0) NOTICES.out();
    render();
    $("prompt").focus();
    return;
  }

  // Failed: the message didn't count; put the prompt back.
  mine.remove();
  if (!$("chat-log").querySelector(".msg")) $("chat-empty").hidden = false;
  $("prompt").value = prompt;
  switch (r.code) {
    case "NO_SESSION":
      s.hadGuest = true;
      await refresh();
      break;
    case "NOT_LINKED":
    case "NEEDS_RELINK":
      await refresh();
      notice(
        "Link Claude first",
        "This guest has no working link, so there is no one to bill. Link Claude and try again.",
      );
      break;
    case "NOT_BILLABLE":
    case "BILLING_NOT_AUTHORIZED":
      NOTICES.notBillable();
      break;
    case "SPEND_LIMIT_REACHED":
      NOTICES.spend();
      break;
    case "OUT_OF_MESSAGES":
      s.messagesLeft = 0;
      NOTICES.out();
      break;
    case "ANTHROPIC_UNAVAILABLE":
      NOTICES.unavailable();
      break;
    case "BAD_PROMPT":
      notice("Check your prompt", r.message);
      break;
    default:
      NOTICES.plain(r);
  }
  render();
}

// ---------- Inspector ----------

/** One JSON line → spans for keys, strings, numbers and literals (text only, no HTML). */
function colorLine(line) {
  const out = document.createDocumentFragment();
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;
  let last = 0;
  for (const m of line.matchAll(re)) {
    out.append(line.slice(last, m.index));
    if (m[1] && m[2]) out.append(el("span", { class: "j-key", text: m[1] }), m[2]);
    else if (m[1]) out.append(el("span", { class: "j-str", text: m[1] }));
    else out.append(el("span", { class: "j-num", text: m[0] }));
    last = m.index + m[0].length;
  }
  out.append(line.slice(last));
  return out;
}

/** Pretty JSON with every top-level key named in `hot` (and its value) highlighted. */
function renderJson(target, body, hot) {
  target.replaceChildren();
  const text = typeof body === "string" ? body : (JSON.stringify(body, null, 2) ?? "");
  let inHot = false;
  let open = 0; // brackets still open inside the highlighted value
  for (const line of text.split("\n")) {
    const key = /^ {2}"([^"]+)":/.exec(line)?.[1];
    if (!inHot && key && hot.includes(key)) {
      inHot = true;
      open = 0;
    }
    const isHot = inHot;
    if (inHot) {
      // Follow nesting so a multi-line value stays highlighted to its closing bracket.
      for (const ch of line.replace(/"(?:[^"\\]|\\.)*"/g, "")) {
        if (ch === "{" || ch === "[") open++;
        if (ch === "}" || ch === "]") open--;
      }
      if (open <= 0) inHot = false;
    }
    target.append(el("span", { class: isHot ? "ln is-hot" : "ln" }, colorLine(line)));
  }
}

function showRequest(ins, usage) {
  if (!ins) return;
  const hot = ins.highlight ?? [];
  $("req-empty").hidden = true;
  $("req").hidden = false;
  $("req-method").textContent = ins.method;
  $("req-url").textContent = ins.url;

  // The SDK's x-stainless-* telemetry headers go in a fold, so the billing ones stand out.
  const row = ([name, value]) =>
    el(
      "div",
      { class: hot.includes(name) ? "is-hot" : "" },
      el("dt", { text: name }),
      el("dd", { text: value }),
    );
  const all = Object.entries(ins.headers ?? {});
  const sdk = all.filter(([n]) => n.startsWith("x-stainless-"));
  const dl = $("req-headers");
  dl.replaceChildren(...all.filter(([n]) => !n.startsWith("x-stainless-")).map(row));
  const fold = $("req-sdk");
  fold.hidden = sdk.length === 0;
  fold.querySelector("summary").textContent = `${sdk.length} SDK telemetry headers (x-stainless-*)`;
  $("req-sdk-list").replaceChildren(...sdk.map(row));
  renderJson($("req-body"), ins.body, hot);

  $("r-profile").textContent = ins.headers?.["anthropic-user-profile-id"] ?? "…";
  $("r-model").textContent = ins.body?.model ?? "…";
  $("r-in").textContent = String(usage?.input_tokens ?? 0);
  $("r-out").textContent = String(usage?.output_tokens ?? 0);
  const receipt = $("receipt");
  $("slot-hint").hidden = true;
  receipt.hidden = false;
  receipt.classList.remove("is-printing");
  void receipt.offsetWidth; // restart the print animation
  receipt.classList.add("is-printing");
  s.receipt = true;
}

// Tabs: click, and arrow keys between them (WAI-ARIA tabs pattern).
const tabs = [...document.querySelectorAll('[role="tab"]')];
function selectTab(tab, focus) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = !on;
  }
  if (focus) tab.focus();
}
for (const t of tabs) {
  t.addEventListener("click", () => selectTab(t, false));
  t.addEventListener("keydown", (e) => {
    const i = tabs.indexOf(t);
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    selectTab(tabs[(next + tabs.length) % tabs.length], true);
  });
}

// ---------- Wiring ----------

$("start-btn").addEventListener("click", start);
$("link-btn").addEventListener("click", link);
$("unlink-btn").addEventListener("click", unlink);
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  send($("prompt").value);
});
$("prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send($("prompt").value);
  }
});
for (const chip of document.querySelectorAll(".chip")) {
  chip.addEventListener("click", () => send(chip.dataset.prompt));
}

// Back button from Anthropic's page with the page restored from bfcache: the
// Link button is still busy and the state may be stale.
addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  for (const id of ["start-btn", "link-btn", "unlink-btn"]) setBusy($(id), false);
  refresh();
});

// Back from Anthropic's page: ?linked=1, or ?link_error=1&error=<code>.
async function boot() {
  const params = new URLSearchParams(location.search);
  const back = params.has("linked") ? "linked" : params.has("link_error") ? "error" : null;
  const errorCode = params.get("error");
  if (back) history.replaceState(null, "", location.pathname);
  // Coming back from Anthropic means there was a guest; if it's gone, the demo reset.
  if (back) s.hadGuest = true;
  const d = await refresh();
  if (!d?.guest) return;
  if (d.messagesLeft <= 0 && linked()) NOTICES.out();
  if (back === "error") NOTICES.linkError(errorCode);
  else if (back === "linked" && linked())
    notice(
      "Linked",
      "Claude usage for this guest is now billed to your organization. Ask Claude something.",
      null,
      "good",
    );
}
boot();
