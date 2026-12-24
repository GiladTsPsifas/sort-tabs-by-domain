/**
 * Small "what closed" toast.
 * Overlay mode: fixed on the page. Window mode: fills the fallback popup.
 * Stays fully visible while the pointer is over it; fades out after the pointer leaves.
 *
 * @param {{ title: string, lines: { reason: string, label: string }[] }} payload
 * @param {{ mode?: "overlay" | "window", onDone?: () => void }} [options]
 */
function installClosedToast(payload, options) {
  const mode = options && options.mode === "window" ? "window" : "overlay";
  const onDone = options && typeof options.onDone === "function" ? options.onDone : null;
  const title = (payload && payload.title) || "Closed tabs";
  const lines = (payload && payload.lines) || [];

  const VISIBLE_MS = options && options.visibleMs > 0 ? options.visibleMs : 4200;
  const FADE_MS = 600;

  const previous = document.getElementById("sort-tabs-closed-toast");
  if (previous) {
    previous.remove();
  }

  const host = document.createElement("div");
  host.id = "sort-tabs-closed-toast";
  host.setAttribute("role", "status");
  host.setAttribute("aria-live", "polite");

  if (mode === "overlay") {
    host.style.setProperty("all", "initial", "important");
    host.style.setProperty("position", "fixed", "important");
    host.style.setProperty("z-index", "2147483647", "important");
    host.style.setProperty("right", "16px", "important");
    host.style.setProperty("bottom", "16px", "important");
    host.style.setProperty("width", "340px", "important");
    host.style.setProperty("max-width", "calc(100vw - 32px)", "important");
    host.style.setProperty("display", "block", "important");
    host.style.setProperty("pointer-events", "auto", "important");
    document.documentElement.appendChild(host);
  } else {
    host.style.setProperty("display", "block", "important");
    host.style.setProperty("min-height", "100vh", "important");
    host.style.setProperty("box-sizing", "border-box", "important");
    host.style.setProperty("pointer-events", "auto", "important");
    document.body.appendChild(host);
  }

  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = [
    ":host { font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; }",
    ".card {",
    "  background: #1a2b32;",
    "  color: #f4f7f8;",
    "  border-radius: 10px;",
    "  box-shadow: 0 10px 28px rgba(0,0,0,.28);",
    "  padding: 10px 12px 8px;",
    "  max-height: 280px;",
    "  overflow: auto;",
    "  opacity: 1;",
    "}",
    mode === "window" ? ".card { border-radius: 0; min-height: 100vh; box-sizing: border-box; }" : "",
    "h2 {",
    "  margin: 0 0 6px;",
    "  font-size: 12px;",
    "  font-weight: 650;",
    "  letter-spacing: .02em;",
    "}",
    "ul { list-style: none; margin: 0; padding: 0; }",
    "li {",
    "  margin: 0 0 6px;",
    "  font-size: 12px;",
    "  line-height: 1.35;",
    "  color: #d5e0e4;",
    "}",
    ".reason { color: #7ec8d4; font-weight: 650; }",
  ].join("\n");

  const card = document.createElement("div");
  card.className = "card";

  const heading = document.createElement("h2");
  heading.textContent = title;
  card.appendChild(heading);

  const list = document.createElement("ul");
  for (const line of lines) {
    const item = document.createElement("li");
    if (line.reason) {
      const reason = document.createElement("span");
      reason.className = "reason";
      reason.textContent = line.reason;
      item.appendChild(reason);
      item.appendChild(document.createTextNode(" - " + (line.label || "")));
    } else {
      item.textContent = line.label || "";
    }
    list.appendChild(item);
  }
  card.appendChild(list);
  shadow.append(style, card);

  let hold = false;
  let hideTimer = 0;
  let removeTimer = 0;

  function clearTimers() {
    clearTimeout(hideTimer);
    clearTimeout(removeTimer);
  }

  function finish() {
    if (hold) {
      return;
    }
    host.remove();
    if (onDone) {
      onDone();
    }
  }

  function arm() {
    clearTimers();
    card.style.transition = "none";
    card.style.opacity = "1";
    hideTimer = setTimeout(() => {
      if (hold) {
        return;
      }
      card.style.transition = `opacity ${FADE_MS}ms ease`;
      card.style.opacity = "0";
      removeTimer = setTimeout(finish, FADE_MS + 40);
    }, VISIBLE_MS);
  }

  function pause() {
    hold = true;
    clearTimers();
    card.style.transition = "none";
    card.style.opacity = "1";
  }

  card.addEventListener("mouseenter", pause);
  card.addEventListener("pointermove", () => {
    if (!hold) {
      pause();
    }
  });
  card.addEventListener("mouseleave", () => {
    hold = false;
    arm();
  });

  arm();
}

/**
 * Sticky “working…” overlay until thinking-done (or status updates).
 * @param {{ title?: string, detail?: string }} payload
 */
function installThinkingToast(payload) {
  const title = (payload && payload.title) || "Working…";
  const detail = (payload && payload.detail) || "Sorting and routing tabs";

  let host = document.getElementById("sort-tabs-thinking-toast");
  if (!host) {
    host = document.createElement("div");
    host.id = "sort-tabs-thinking-toast";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    host.style.setProperty("all", "initial", "important");
    host.style.setProperty("position", "fixed", "important");
    host.style.setProperty("z-index", "2147483647", "important");
    host.style.setProperty("right", "16px", "important");
    host.style.setProperty("bottom", "16px", "important");
    host.style.setProperty("width", "300px", "important");
    host.style.setProperty("max-width", "calc(100vw - 32px)", "important");
    host.style.setProperty("display", "block", "important");
    host.style.setProperty("pointer-events", "none", "important");
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = [
      ":host { font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; }",
      ".card {",
      "  display: flex;",
      "  gap: 12px;",
      "  align-items: flex-start;",
      "  background: #1a2b32;",
      "  color: #f4f7f8;",
      "  border-radius: 10px;",
      "  box-shadow: 0 10px 28px rgba(0,0,0,.28);",
      "  padding: 12px 14px;",
      "}",
      ".spinner {",
      "  flex: 0 0 auto;",
      "  width: 18px;",
      "  height: 18px;",
      "  margin-top: 1px;",
      "  border: 2px solid #3d5a63;",
      "  border-top-color: #7ec8d4;",
      "  border-radius: 50%;",
      "  animation: spin 0.7s linear infinite;",
      "}",
      "@keyframes spin { to { transform: rotate(360deg); } }",
      ".text { min-width: 0; flex: 1; }",
      "h2 { margin: 0 0 4px; font-size: 13px; font-weight: 650; }",
      ".detail { margin: 0; font-size: 12px; color: #a8c5cc; }",
    ].join("\n");
    const card = document.createElement("div");
    card.className = "card";
    const spinner = document.createElement("div");
    spinner.className = "spinner";
    spinner.setAttribute("aria-hidden", "true");
    const text = document.createElement("div");
    text.className = "text";
    const heading = document.createElement("h2");
    heading.id = "thinking-title";
    const detailEl = document.createElement("p");
    detailEl.className = "detail";
    detailEl.id = "thinking-detail";
    text.append(heading, detailEl);
    card.append(spinner, text);
    shadow.append(style, card);
  }

  const shadow = host.shadowRoot;
  const heading = shadow && shadow.getElementById("thinking-title");
  const detailEl = shadow && shadow.getElementById("thinking-detail");
  if (heading) {
    heading.textContent = title.replace(/\.+$/, "");
  }
  if (detailEl) {
    detailEl.textContent = detail;
  }
}

function removeThinkingToast() {
  const host = document.getElementById("sort-tabs-thinking-toast");
  if (host) {
    host.remove();
  }
}

if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message) => {
    if (!message) {
      return;
    }
    try {
      if (message.type === "closed-toast") {
        installClosedToast(message.payload);
        return;
      }
      if (message.type === "thinking-toast") {
        installThinkingToast(message.payload || {});
        return;
      }
      if (message.type === "thinking-status") {
        installThinkingToast(message.payload || {});
        return;
      }
      if (message.type === "thinking-done") {
        removeThinkingToast();
      }
    } catch (err) {
      console.warn("Toast message failed:", err);
    }
  });
}
