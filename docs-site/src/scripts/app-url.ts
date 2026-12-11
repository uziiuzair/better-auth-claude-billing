// "Your app's URL": the reader types their app's URL once and every example URL on every
// page uses it. Pages are written with a sentinel host (SENTINEL_ORIGIN, plus
// "/api/auth" for Better Auth's base path); this script swaps it in text nodes, in
// Expressive Code's copy buttons (their `data-code` attribute) and in links. Without
// JavaScript the sentinel stays, and it reads fine on its own.
//
// Only two strings are stored, in localStorage: the app URL and the base path.

const SENTINEL_ORIGIN = "https://your-app.example";
const SENTINEL_RE = /https:\/\/your-app\.example(\/api\/auth)?/g;
const SENTINEL_TEST = "your-app.example";

const KEY_URL = "bacb-docs:app-url";
const KEY_BASE = "bacb-docs:base-path";
const DEFAULT_BASE_PATH = "/api/auth";

/** Where to send readers on pages without the panel. */
const PANEL_HREF = "/console-setup/#your-app-url";

type Values = { appUrl: string; basePath: string };

// ---------------------------------------------------------------------------
// Validation

type UrlResult =
  | { ok: true; value: string; local: boolean; nonStandardPort: boolean }
  | { ok: false; error: string };

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1";
}

export function parseAppUrl(raw: string): UrlResult {
  const input = raw.trim().replace(/\/+$/, "");
  if (!input) return { ok: false, error: "Enter your app's address, like https://app.acme.dev." };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    return { ok: false, error: `Start with https://, for example https://${input}.` };
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, error: "That doesn't look like a URL. Try https://app.acme.dev." };
  }
  const local = isLocalHost(url.hostname);
  if (url.protocol === "http:" && !local) {
    return {
      ok: false,
      error: "Use https://. Plain http:// only works for localhost and 127.0.0.1.",
    };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "Use an https:// address." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Leave out the user name and password." };
  }
  if (url.search || url.hash) {
    return { ok: false, error: "Leave out the ? and # parts: just the scheme and host." };
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return {
      ok: false,
      error: `Enter just ${url.origin} here, and put ${url.pathname} in “Better Auth base path”.`,
    };
  }
  return { ok: true, value: url.origin, local, nonStandardPort: url.port !== "" };
}

type BaseResult = { ok: true; value: string } | { ok: false; error: string };

export function parseBasePath(raw: string): BaseResult {
  let input = raw.trim();
  if (!input) return { ok: true, value: DEFAULT_BASE_PATH };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    return { ok: false, error: "Only the path goes here, like /api/auth." };
  }
  if (!input.startsWith("/")) input = `/${input}`;
  input = input.replace(/\/+$/, "");
  if (/[\s?#]/.test(input)) {
    return { ok: false, error: "Use a plain path, like /api/auth (no spaces, ? or #)." };
  }
  return { ok: true, value: input };
}

// ---------------------------------------------------------------------------
// Storage (only the two strings)

function load(): Values | null {
  try {
    const appUrl = localStorage.getItem(KEY_URL);
    if (!appUrl) return null;
    const url = parseAppUrl(appUrl);
    const base = parseBasePath(localStorage.getItem(KEY_BASE) ?? DEFAULT_BASE_PATH);
    if (!url.ok || !base.ok) return null;
    return { appUrl: url.value, basePath: base.value };
  } catch {
    return null;
  }
}

function save(values: Values | null): void {
  try {
    if (values) {
      localStorage.setItem(KEY_URL, values.appUrl);
      localStorage.setItem(KEY_BASE, values.basePath);
    } else {
      localStorage.removeItem(KEY_URL);
      localStorage.removeItem(KEY_BASE);
    }
  } catch {
    // Storage blocked: the values still apply to this page.
  }
}

function baseUrl(v: Values): string {
  return v.appUrl + v.basePath;
}

// ---------------------------------------------------------------------------
// DOM replacement. Originals are remembered so the values can change or reset.

const textOriginals = new Map<Text, string>();
const attrOriginals = new Map<Element, Map<string, string>>();
const ATTRS = ["data-code", "href"];

function skip(node: Node): boolean {
  const el = node instanceof Element ? node : node.parentElement;
  return !el || !!el.closest("[data-appurl-skip], script, style, textarea, input, noscript");
}

function collect(root: ParentNode): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    if (!textOriginals.has(t) && t.data.includes(SENTINEL_TEST) && !skip(t)) {
      textOriginals.set(t, t.data);
    }
  }
  for (const attr of ATTRS) {
    for (const el of root.querySelectorAll(`[${attr}*="${SENTINEL_TEST}"]`)) {
      if (skip(el)) continue;
      let m = attrOriginals.get(el);
      if (!m) {
        m = new Map();
        attrOriginals.set(el, m);
      }
      if (!m.has(attr)) m.set(attr, el.getAttribute(attr) ?? "");
    }
  }
}

function rewrite(s: string, v: Values | null): string {
  if (!v) return s;
  return s.replace(SENTINEL_RE, (_m, withBase?: string) => (withBase ? baseUrl(v) : v.appUrl));
}

function applyValues(v: Values | null): void {
  for (const [node, original] of textOriginals) {
    if (!node.isConnected) {
      textOriginals.delete(node);
      continue;
    }
    const next = rewrite(original, v);
    if (node.data !== next) node.data = next;
  }
  for (const [el, attrs] of attrOriginals) {
    if (!el.isConnected) {
      attrOriginals.delete(el);
      continue;
    }
    for (const [attr, original] of attrs) el.setAttribute(attr, rewrite(original, v));
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-appurl-template]")) {
    renderWithBreaks(el, rewrite(el.dataset.appurlTemplate ?? "", v));
  }
  renderIndicators(v);
  for (const panel of document.querySelectorAll<HTMLElement>("[data-appurl-panel]")) {
    syncPanel(panel, v);
  }
}

/** Same break points as ConsoleValues.astro: after each path slash. */
const BREAKS = /(?<=[^/]\/)(?=[^/])/;

function renderWithBreaks(el: HTMLElement, text: string): void {
  if (el.textContent === text) return;
  const nodes: Node[] = [];
  text.split(BREAKS).forEach((part, i) => {
    if (i > 0) nodes.push(document.createElement("wbr"));
    nodes.push(document.createTextNode(part));
  });
  el.replaceChildren(...nodes);
}

// ---------------------------------------------------------------------------
// "Using: … · change" indicator on pages that use the URL but have no panel.

function pageUsesUrl(): boolean {
  return textOriginals.size > 0 || attrOriginals.size > 0;
}

function renderIndicators(v: Values | null): void {
  const content = document.querySelector(".sl-markdown-content");
  if (!content) return;
  let indicator = document.querySelector<HTMLElement>("[data-appurl-indicator]");
  const hasPanel = !!document.querySelector("[data-appurl-panel]");
  if (hasPanel || !v || !pageUsesUrl()) {
    indicator?.remove();
    return;
  }
  if (!indicator) {
    indicator = document.createElement("p");
    indicator.className = "bacb-appurl-indicator not-content";
    indicator.setAttribute("data-appurl-indicator", "");
    indicator.setAttribute("data-appurl-skip", "");
    indicator.append("Examples use ");
    const code = document.createElement("code");
    indicator.append(code, " · ");
    const link = document.createElement("a");
    link.href = PANEL_HREF;
    link.textContent = "change";
    link.setAttribute("aria-label", "Change your app's URL");
    indicator.append(link);
    content.prepend(indicator);
  }
  const code = indicator.querySelector("code");
  if (code) code.textContent = baseUrl(v);
}

// ---------------------------------------------------------------------------
// The panel

function q<T extends Element>(root: Element, sel: string): T {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`app-url: missing ${sel}`);
  return el;
}

function syncPanel(panel: HTMLElement, v: Values | null): void {
  const using = q<HTMLElement>(panel, "[data-appurl-using]");
  const usingValue = q<HTMLElement>(panel, "[data-appurl-using-value]");
  const form = q<HTMLFormElement>(panel, "form");
  const url = q<HTMLInputElement>(panel, "[name=appUrl]");
  const base = q<HTMLInputElement>(panel, "[name=basePath]");
  const reset = q<HTMLButtonElement>(panel, "[data-appurl-reset]");
  usingValue.textContent = v ? baseUrl(v) : "";
  using.hidden = !v;
  reset.disabled = !v;
  // Don't fight the reader while they type in this panel.
  if (!panel.contains(document.activeElement) || !panel.dataset.dirty) {
    url.value = v?.appUrl ?? "";
    base.value = v?.basePath ?? DEFAULT_BASE_PATH;
  }
  if (!panel.dataset.editing) form.hidden = !!v;
  const local = v ? parseAppUrl(v.appUrl) : null;
  q<HTMLElement>(panel, "[data-appurl-local]").hidden = !(local?.ok && local.local);
  q<HTMLElement>(panel, "[data-appurl-port]").hidden = !(
    local?.ok &&
    !local.local &&
    local.nonStandardPort
  );
}

function announce(message: string): void {
  for (const live of document.querySelectorAll<HTMLElement>("[data-appurl-status]")) {
    live.textContent = "";
    // A fresh text node makes screen readers announce repeats too.
    setTimeout(() => {
      live.textContent = message;
    }, 50);
  }
}

function setError(panel: HTMLElement, field: "url" | "base", message: string | null): void {
  const input = q<HTMLInputElement>(panel, field === "url" ? "[name=appUrl]" : "[name=basePath]");
  const error = q<HTMLElement>(panel, `[data-appurl-error=${field}]`);
  error.textContent = message ?? "";
  error.hidden = !message;
  if (message) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

let current: Values | null = null;
let announceTimer: ReturnType<typeof setTimeout> | undefined;

function commit(v: Values | null, opts: { announceNow: boolean }): void {
  const changed = v?.appUrl !== current?.appUrl || v?.basePath !== current?.basePath;
  current = v;
  save(v);
  applyValues(v);
  if (!changed) return;
  const message = v
    ? `Examples now use ${baseUrl(v)}.`
    : `Examples now use the placeholder ${SENTINEL_ORIGIN}.`;
  clearTimeout(announceTimer);
  if (opts.announceNow) announce(message);
  else announceTimer = setTimeout(() => announce(message), 700);
}

function readPanel(
  panel: HTMLElement,
  showErrors: boolean,
): { values: Values | null; valid: boolean } {
  const urlRes = parseAppUrl(q<HTMLInputElement>(panel, "[name=appUrl]").value);
  const baseRes = parseBasePath(q<HTMLInputElement>(panel, "[name=basePath]").value);
  if (showErrors || urlRes.ok) setError(panel, "url", urlRes.ok ? null : urlRes.error);
  if (showErrors || baseRes.ok) setError(panel, "base", baseRes.ok ? null : baseRes.error);
  if (!urlRes.ok || !baseRes.ok) return { values: null, valid: false };
  return { values: { appUrl: urlRes.value, basePath: baseRes.value }, valid: true };
}

function wirePanel(panel: HTMLElement): void {
  if (panel.dataset.wired) return;
  panel.dataset.wired = "1";
  panel.hidden = false;
  const form = q<HTMLFormElement>(panel, "form");
  const url = q<HTMLInputElement>(panel, "[name=appUrl]");
  const base = q<HTMLInputElement>(panel, "[name=basePath]");

  const onInput = () => {
    panel.dataset.dirty = "1";
    panel.dataset.editing = "1";
    const { values, valid } = readPanel(panel, false);
    if (valid) commit(values, { announceNow: false });
  };
  url.addEventListener("input", onInput);
  base.addEventListener("input", onInput);
  for (const input of [url, base]) {
    input.addEventListener("blur", () => {
      if (input.value.trim() || input === base) readPanel(panel, true);
    });
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const { values, valid } = readPanel(panel, true);
    if (!valid) {
      (url.getAttribute("aria-invalid") ? url : base).focus();
      return;
    }
    delete panel.dataset.dirty;
    delete panel.dataset.editing;
    if (values) url.value = values.appUrl;
    if (values) base.value = values.basePath;
    clearTimeout(announceTimer);
    current = null; // force the announcement on an explicit save
    commit(values, { announceNow: true });
    q<HTMLButtonElement>(panel, "[data-appurl-change]").focus();
  });

  q<HTMLButtonElement>(panel, "[data-appurl-change]").addEventListener("click", () => {
    panel.dataset.editing = "1";
    form.hidden = false;
    url.focus();
    url.select();
  });

  q<HTMLButtonElement>(panel, "[data-appurl-reset]").addEventListener("click", () => {
    delete panel.dataset.dirty;
    delete panel.dataset.editing;
    setError(panel, "url", null);
    setError(panel, "base", null);
    commit(null, { announceNow: true });
    form.hidden = false;
    url.value = "";
    base.value = DEFAULT_BASE_PATH;
    url.focus();
  });

  form.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && panel.dataset.editing && current) {
      delete panel.dataset.editing;
      delete panel.dataset.dirty;
      setError(panel, "url", null);
      setError(panel, "base", null);
      applyValues(current);
      q<HTMLButtonElement>(panel, "[data-appurl-change]").focus();
    }
  });
}

// ---------------------------------------------------------------------------
// Copy buttons in the "Values to paste" table

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function onCopyClick(event: Event): void {
  const button = (event.target as Element | null)?.closest<HTMLButtonElement>("[data-copy]");
  if (!button) return;
  const target = button.closest("tr")?.querySelector<HTMLElement>("[data-copy-value]");
  if (!target) return;
  const text = target.textContent ?? "";
  void copyText(text).then((ok) => {
    if (!ok) {
      // Fall back to selecting the value so the reader can press Ctrl/Cmd+C.
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    const label = button.querySelector("[data-copy-label]");
    if (label) {
      label.textContent = ok ? "Copied" : "Selected";
      setTimeout(() => {
        label.textContent = "Copy";
      }, 1600);
    }
    announce(ok ? `Copied ${text}` : `Selected ${text}; press Ctrl or Command plus C to copy.`);
  });
}

// ---------------------------------------------------------------------------
// Start, and re-run after client-side navigation if a router is ever added.

let listening = false;

function init(): void {
  current = load();
  collect(document.body);
  for (const panel of document.querySelectorAll<HTMLElement>("[data-appurl-panel]")) {
    wirePanel(panel);
  }
  applyValues(current);
  if (listening) return;
  listening = true;
  document.addEventListener("click", onCopyClick);
  // Another tab changed the values.
  window.addEventListener("storage", (event) => {
    if (event.key === KEY_URL || event.key === KEY_BASE || event.key === null) {
      current = load();
      applyValues(current);
    }
  });
}

init();
document.addEventListener("astro:page-load", init);
