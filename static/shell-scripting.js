"use strict";

const socket = io({ transports: ["polling"] });

const CURRENT_LAB = "shell_scripting";
const HOSTS = ["shell-scripting-server"];

const startSound = new Audio("/static/sounds/start_sound.mp3");
const stopSound = new Audio("/static/sounds/stop_sound.mp3");

const DEFAULT_LAB_DURATION_SECONDS = 3600;
const TERMINAL_POLL_INTERVAL_MS = 50;
const INPUT_FLUSH_DELAY_MS = 5;
const MAX_SAVED_TERMINAL_OUTPUT = 500000;
const TERMINAL_STORAGE_KEY = "shell-scripting-terminal-persistent-state-v1";

const DOCUMENT_CATEGORIES = ["Beginner", "Intermediate", "Advanced"];

const terminalElement = document.getElementById("terminal");
const terminalState = document.getElementById("terminalState");
const hostStatus = document.getElementById("hostStatus");

let activeContainer = HOSTS[0];
let expiryTimestamp = null;
let statusRefreshInProgress = false;
let labCreatedLocally = false;
let resizing = false;
let labCreatingMessageShown = false;
let fastConnectionCheck = null;
let progressData = null;
let progressBusy = false;
let loadedDocuments = [];
let selectedDocument = null;
let selectedCategory = "Beginner";
let documentLoadInProgress = false;

const terminals = {};
const fitAddons = {};
const terminalSessions = {};
const pollTimers = {};
const inputQueues = {};
const inputFlushTimers = {};
const pollingInProgress = {};
const terminalConnectionsInProgress = {};
const savedTerminalState = loadSavedTerminalState();

const labEndpoint = (path) => `/api/${CURRENT_LAB}${path}`;

function playSound(sound) {
  sound.currentTime = 0;
  sound.play().catch(() => {});
}

function loadSavedTerminalState() {
  try {
    return JSON.parse(localStorage.getItem(TERMINAL_STORAGE_KEY)) || {};
  } catch (_) {
    return {};
  }
}

function saveTerminalState(container) {
  try {
    savedTerminalState[container] = {
      session_id: terminalSessions[container] || null,
      output: savedTerminalState[container]?.output || "",
      updated_at: Date.now(),
    };

    localStorage.setItem(
      TERMINAL_STORAGE_KEY,
      JSON.stringify(savedTerminalState),
    );
  } catch (_) {}
}

function saveTerminalOutput(container, output) {
  if (!output) return;

  try {
    if (!savedTerminalState[container]) {
      savedTerminalState[container] = {
        session_id: terminalSessions[container] || null,
        output: "",
        updated_at: Date.now(),
      };
    }

    savedTerminalState[container].output += output;

    if (
      savedTerminalState[container].output.length >
      MAX_SAVED_TERMINAL_OUTPUT
    ) {
      savedTerminalState[container].output =
        savedTerminalState[container].output.slice(
          -MAX_SAVED_TERMINAL_OUTPUT,
        );
    }

    savedTerminalState[container].updated_at = Date.now();

    localStorage.setItem(
      TERMINAL_STORAGE_KEY,
      JSON.stringify(savedTerminalState),
    );
  } catch (_) {}
}

function restoreTerminalState(container) {
  const saved = savedTerminalState[container];

  if (!saved) return;

  if (saved.session_id) {
    terminalSessions[container] = saved.session_id;
  }

  if (saved.output && terminals[container]) {
    terminals[container].write(saved.output);
  }
}

function clearSavedTerminalState(container) {
  delete savedTerminalState[container];

  try {
    localStorage.setItem(
      TERMINAL_STORAGE_KEY,
      JSON.stringify(savedTerminalState),
    );
  } catch (_) {}
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });

  const data = await response.json().catch(() => ({
    success: false,
    error: `HTTP ${response.status}`,
  }));

  if (!response.ok || data.success === false) {
    throw new Error(
      data.error || data.stderr || data.stdout || `HTTP ${response.status}`,
    );
  }

  return data;
}

function setLoading(button, loading, text = "Working...") {
  if (!button) return;

  if (loading) {
    if (!button.dataset.originalText) {
      button.dataset.originalText = button.textContent;
    }

    button.textContent = text;
    button.disabled = true;
  } else {
    button.textContent = button.dataset.originalText || button.textContent;
    delete button.dataset.originalText;
    button.disabled = false;
  }
}

// -------------------------------------------------------------------------
// Terminal
// -------------------------------------------------------------------------

function createLocalTerminal(container) {
  if (terminals[container]) return;

  const terminal = new Terminal({
    cursorBlink: true,
    convertEol: true,
    scrollback: 5000,
    fontSize: 13,
    fontFamily: "Consolas, 'Courier New', monospace",
    theme: {
      background: "#080d18",
      foreground: "#e5edf7",
      cursor: "#82aaff",
    },
  });

  const FitAddonClass = window.FitAddon?.FitAddon;
  let fit;

  if (typeof FitAddonClass === "function") {
    fit = new FitAddonClass();
    terminal.loadAddon(fit);
  } else {
    console.error("FitAddon is unavailable.");
    fit = { fit: () => {} };
  }

  terminal.open(terminalElement);

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;

    const isCtrl = event.ctrlKey || event.metaKey;
    if (!isCtrl) return true;

    const key = event.key.toLowerCase();

    if (key === "c" && terminal.hasSelection()) {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard
          .writeText(terminal.getSelection())
          .catch((error) => console.error("Copy failed:", error));
      }

      terminal.clearSelection();
      return false;
    }

    if (key === "v") {
      if (navigator.clipboard?.readText) {
        navigator.clipboard
          .readText()
          .then((text) => {
            if (text) terminal.paste(text);
          })
          .catch(() => {});
      }

      return false;
    }

    return true;
  });

  terminals[container] = terminal;
  fitAddons[container] = fit;
  inputQueues[container] = "";
  pollingInProgress[container] = false;

  terminal.onData((data) => {
    if (!terminalSessions[container]) return;

    inputQueues[container] += data;

    if (!inputFlushTimers[container]) {
      inputFlushTimers[container] = setTimeout(() => {
        inputFlushTimers[container] = null;
        flushTerminalInput(container);
      }, INPUT_FLUSH_DELAY_MS);
    }
  });

  terminal.onResize((size) => {
    const sessionId = terminalSessions[container];
    if (!sessionId) return;

    fetch(`/api/terminal/${sessionId}/resize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cols: size.cols,
        rows: size.rows,
      }),
    }).catch(() => {});
  });

  terminal.write("\x1b[?25l");
}

async function flushTerminalInput(container) {
  const sessionId = terminalSessions[container];

  if (!sessionId || !inputQueues[container]) return;

  const data = inputQueues[container];
  inputQueues[container] = "";

  try {
    const response = await fetch(`/api/terminal/${sessionId}/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data }),
    });

    if (!response.ok) throw new Error("Terminal input failed.");
  } catch (_) {
    if (terminalSessions[container] === sessionId) {
      inputQueues[container] = data + inputQueues[container];
    }
  }

  if (inputQueues[container] && terminalSessions[container]) {
    inputFlushTimers[container] = setTimeout(() => {
      inputFlushTimers[container] = null;
      flushTerminalInput(container);
    }, INPUT_FLUSH_DELAY_MS);
  }
}

function updateTerminalStateLabel() {
  if (!terminalState) return;

  if (terminalSessions[activeContainer]) {
    terminalState.textContent = "Connected";
    terminalState.className = "terminal-state online";
  } else if (labCreatingMessageShown) {
    terminalState.textContent = "Setting up...";
    terminalState.className = "terminal-state";
  }
}

function showActiveTerminal() {
  if (!terminalElement) return;

  terminalElement.replaceChildren();

  createLocalTerminal(activeContainer);
  terminals[activeContainer].open(terminalElement);

  requestAnimationFrame(() => {
    resizeActiveTerminal();

    if (terminalSessions[activeContainer]) {
      terminals[activeContainer].write("\x1b[?25h");
      terminals[activeContainer].focus();
    } else {
      terminals[activeContainer].write("\x1b[?25l");
      terminals[activeContainer].blur();
    }
  });

  restoreTerminalState(activeContainer);

  terminalState.textContent = terminalSessions[activeContainer]
    ? "Connected"
    : "Not connected";

  terminalState.className = terminalSessions[activeContainer]
    ? "terminal-state online"
    : "terminal-state";

  updateTerminalStateLabel();
}

function showCreatingMessage() {
  if (labCreatingMessageShown) return;

  labCreatingMessageShown = true;
  createLocalTerminal(activeContainer);

  terminals[activeContainer].write(
    "\r\n\x1b[33m[lab] Creating Shell Scripting lab...\x1b[0m\r\n" +
    "\x1b[33m[lab] The terminal will connect automatically when the lab is ready.\x1b[0m\r\n",
  );

  updateTerminalStateLabel();
}

function showReadyMessage() {
  labCreatingMessageShown = false;
  createLocalTerminal(activeContainer);

  terminals[activeContainer].write(
    "\r\n\x1b[32m[lab] Setup complete. Connecting...\x1b[0m\r\n",
  );
}

async function connectTerminal(container) {
  createLocalTerminal(container);

  if (terminalConnectionsInProgress[container]) {
    return terminalConnectionsInProgress[container];
  }

  if (terminalSessions[container]) return;

  terminalConnectionsInProgress[container] = (async () => {
    try {
      const saved = savedTerminalState[container];
      const savedSessionId = saved?.session_id;

      if (savedSessionId) {
        try {
          const response = await fetch(
            `/api/terminal/${savedSessionId}/read`,
            { cache: "no-store" },
          );

          if (response.ok) {
            const data = await response.json();

            if (!data.closed) {
              terminalSessions[container] = savedSessionId;

              if (data.output) {
                terminals[container].write(data.output);
                saveTerminalOutput(container, data.output);
              }

              terminals[container].write("\x1b[?25h");
              pollTerminal(container);
              resizeActiveTerminal();
              return;
            }
          }
        } catch (_) {}

        clearSavedTerminalState(container);
      }

      const data = await api(labEndpoint("/terminal/open"), {
        method: "POST",
        body: JSON.stringify({ container }),
      });

      if (!data.session_id) throw new Error("Terminal session was not created.");

      terminalSessions[container] = data.session_id;
      saveTerminalState(container);

      terminals[container].write("\x1b[?25h");
      terminals[container].focus();

      
      terminalState.textContent = "Connected";
      terminalState.className = "terminal-state online";
      pollTerminal(container);
      resizeActiveTerminal();
    } catch (error) {
      terminalState.textContent = "Connection failed";
      terminalState.className = "terminal-state error";
      console.error("Terminal connection failed:", error);
    } finally {
      delete terminalConnectionsInProgress[container];
    }
  })();

  return terminalConnectionsInProgress[container];
}

async function pollTerminal(container) {
  const sessionId = terminalSessions[container];

  if (!sessionId || !terminals[container] || pollingInProgress[container]) {
    return;
  }

  pollingInProgress[container] = true;

  try {
    const response = await fetch(`/api/terminal/${sessionId}/read`, {
      cache: "no-store",
    });

    const data = await response.json();

    if (data.output) {
      terminals[container].write(data.output);
      saveTerminalOutput(container, data.output);
    }

    if (data.closed || !response.ok) {
      clearTimeout(pollTimers[container]);
      delete pollTimers[container];
      delete terminalSessions[container];

      clearSavedTerminalState(container);

      if (container === activeContainer) {
        terminalState.textContent = "Session closed";
        terminalState.className = "terminal-state";
        terminals[container].write("\x1b[?25l");
        terminals[container].blur();
      }

      return;
    }
  } catch (_) {
  } finally {
    pollingInProgress[container] = false;
  }

  if (terminalSessions[container] === sessionId) {
    pollTimers[container] = setTimeout(
      () => pollTerminal(container),
      TERMINAL_POLL_INTERVAL_MS,
    );
  }
}

async function closeTerminalSession(container) {
  const sessionId = terminalSessions[container];

  clearTimeout(pollTimers[container]);
  clearTimeout(inputFlushTimers[container]);

  delete pollTimers[container];
  delete inputFlushTimers[container];

  inputQueues[container] = "";

  if (sessionId) {
    try {
      await fetch(`/api/terminal/${sessionId}`, {
        method: "DELETE",
      });
    } catch (_) {}
  }

  delete terminalSessions[container];
  clearSavedTerminalState(container);

  if (terminals[container]) {
    terminals[container].reset();
    terminals[container].write("\x1b[?25l");
    terminals[container].blur();
  }
}

function clearTerminalScreen(container) {
  clearTimeout(pollTimers[container]);
  clearTimeout(inputFlushTimers[container]);

  delete pollTimers[container];
  delete inputFlushTimers[container];

  inputQueues[container] = "";
  delete terminalSessions[container];

  clearSavedTerminalState(container);

  if (terminals[container]) {
    terminals[container].reset();
    terminals[container].write("\x1b[?25l");
    terminals[container].blur();
  }
}

function resizeActiveTerminal() {
  if (resizing) return;

  const fit = fitAddons[activeContainer];
  if (!fit || !terminals[activeContainer]) return;

  try {
    fit.fit();
    terminals[activeContainer].refresh(
      0,
      terminals[activeContainer].rows - 1,
    );
  } catch (_) {}
}

// -------------------------------------------------------------------------
// Timer
// -------------------------------------------------------------------------

function saveTimerExpiry(timestamp) {
  try {
    if (timestamp === null) {
      localStorage.removeItem("shell-scripting-expiry");
    } else {
      localStorage.setItem("shell-scripting-expiry", String(timestamp));
    }
  } catch (_) {}
}

function restoreTimerExpiry() {
  try {
    const savedExpiry = Number(
      localStorage.getItem("shell-scripting-expiry"),
    );

    if (Number.isFinite(savedExpiry) && savedExpiry > 0) {
      expiryTimestamp = savedExpiry;
      labCreatedLocally = true;
    }
  } catch (_) {}
}

function clearCountdown() {
  expiryTimestamp = null;
  labCreatedLocally = false;
  saveTimerExpiry(null);
  renderTimer();
}

function startCountdown(seconds) {
  expiryTimestamp = Date.now() + Math.ceil(seconds) * 1000;
  labCreatedLocally = true;
  saveTimerExpiry(expiryTimestamp);
  renderTimer();
}

function updateTimerFromStatus(data) {
  const remaining = Number(data.remaining_seconds);

  if (
    data.remaining_seconds !== null &&
    data.remaining_seconds !== undefined &&
    Number.isFinite(remaining) &&
    remaining > 0
  ) {
    expiryTimestamp = Date.now() + remaining * 1000;
    labCreatedLocally = true;
    saveTimerExpiry(expiryTimestamp);
    renderTimer();
    return;
  }

  if (labCreatedLocally && expiryTimestamp !== null) {
    renderTimer();
    return;
  }

  if (data.running && expiryTimestamp === null) {
    restoreTimerExpiry();

    if (expiryTimestamp === null) {
      startCountdown(DEFAULT_LAB_DURATION_SECONDS);
    }
  } else if (!data.running && !data.creating) {
    clearCountdown();
  }
}

function renderTimer() {
  const timer = document.getElementById("clusterTimer");
  if (!timer) return;

  if (expiryTimestamp === null) {
    timer.textContent = "--:--:--";
    return;
  }

  const seconds = Math.max(
    0,
    Math.ceil((expiryTimestamp - Date.now()) / 1000),
  );

  const hours = String(Math.floor(seconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  const secs = String(seconds % 60).padStart(2, "0");

  timer.textContent = `${hours}:${minutes}:${secs}`;

  if (seconds === 0) {
    expiryTimestamp = null;
    labCreatedLocally = false;
    saveTimerExpiry(null);
    refreshStatus();
  }
}

// -------------------------------------------------------------------------
// Lab status
// -------------------------------------------------------------------------

async function refreshStatus() {
  if (statusRefreshInProgress) return;

  statusRefreshInProgress = true;

  try {
    const data = await api(labEndpoint("/status"));
    const item = data.containers?.shell_scripting || {};

    const running = item.state === "running";
    const statusElement = document.getElementById("shellScriptingStatus");

    if (statusElement) {
      statusElement.textContent = running
        ? "Running"
        : item.status || "Not created";
    }

    const hostButton = document.querySelector(
      '.host-item[data-container="shell-scripting-server"]',
    );

    hostButton?.classList.toggle("running", running);
    hostButton?.classList.toggle("stopped", !running);

    if (hostStatus) {
      hostStatus.textContent = running ? "Connected" : "Not running";
      hostStatus.className = running ? "status-pill online" : "status-pill";
    }

    updateTimerFromStatus(data);

    const createButton = document.getElementById("createClusterBtn");
    const stopButton = document.getElementById("stopClusterBtn");
    const destroyButton = document.getElementById("destroyClusterBtn");

    if (createButton && !createButton.dataset.originalText) {
      createButton.disabled = Boolean(data.creating || running);
    }

    if (stopButton) stopButton.disabled = !running;

    if (destroyButton) {
      destroyButton.disabled = !data.has_containers && !running;
    }

    if (data.creating) {
      showCreatingMessage();
    } else if (running) {
      labCreatingMessageShown = false;
      await connectTerminal(activeContainer);
    } else if (!data.has_containers) {
      labCreatingMessageShown = false;
    }
  } catch (_) {
    if (hostStatus) {
      hostStatus.textContent = "Connection failed";
      hostStatus.className = "status-pill";
    }
  } finally {
    statusRefreshInProgress = false;
  }
}

function startFastConnectionCheck() {
  clearInterval(fastConnectionCheck);

  fastConnectionCheck = setInterval(async () => {
    try {
      const data = await api(labEndpoint("/status"));
      const item = data.containers?.shell_scripting || {};

      if (item.state === "running") {
        clearInterval(fastConnectionCheck);
        fastConnectionCheck = null;

        showReadyMessage();
        await connectTerminal(activeContainer);
      }
    } catch (_) {}
  }, 250);
}

// -------------------------------------------------------------------------
// Document helpers
// -------------------------------------------------------------------------

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

function markdownToHtml(markdown) {
  const lines = String(markdown).replace(/\r\n/g, "\n").split("\n");
  const output = [];
  let paragraph = [];
  let codeLines = [];
  let inCode = false;
  let codeLanguage = "";
  let listType = null;
  let listItems = [];

  function inlineMarkdown(value) {
    let text = escapeHtml(value);
    text = text.replace(/`([^`]+)`/g, "<code>$1</code>");
    text = text.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/\*(.+?)\*/g, "<em>$1</em>");
    return text;
  }

  function flushParagraph() {
    if (!paragraph.length) return;
    output.push(`<p>${inlineMarkdown(paragraph.join(" ").trim())}</p>`);
    paragraph = [];
  }

  function flushCode() {
    output.push(
      `<pre><code class="language-${escapeHtml(codeLanguage || "text")}">${escapeHtml(codeLines.join("\n"))}</code></pre>`,
    );
    codeLines = [];
    codeLanguage = "";
  }

  function flushList() {
    if (listType && listItems.length) {
      output.push(
        `<${listType}>${listItems.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</${listType}>`,
      );
    }

    listType = null;
    listItems = [];
  }

  for (const line of lines) {
    const fence = line.match(/^\s*```([\w.+-]*)\s*$/);

    if (fence) {
      flushParagraph();
      flushList();

      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        inCode = true;
        codeLanguage = fence[1] || "text";
      }

      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);

    if (heading) {
      flushParagraph();
      flushList();

      const level = heading[1].length;
      output.push(
        `<h${level}>${inlineMarkdown(heading[2])}</h${level}>`,
      );
      continue;
    }

    if (/^\s*---+\s*$/.test(line)) {
      flushParagraph();
      flushList();
      output.push("<hr>");
      continue;
    }

    const quote = line.match(/^\s*>\s?(.*)$/);

    if (quote) {
      flushParagraph();
      flushList();
      output.push(`<blockquote><p>${inlineMarkdown(quote[1])}</p></blockquote>`);
      continue;
    }

    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+\.\s+(.+)$/);

    if (unordered || ordered) {
      flushParagraph();

      const type = unordered ? "ul" : "ol";

      if (listType !== type) {
        flushList();
        listType = type;
      }

      listItems.push((unordered || ordered)[1]);
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  if (inCode) flushCode();

  flushParagraph();
  flushList();

  return `<div class="markdown-body">${output.join("\n")}</div>`;
}

function getDocumentCategory(doc) {
  const source = String(doc.name || doc.path || "")
    .replace(/\\/g, "/")
    .toLowerCase();

  const supplied = String(doc.category || "").trim().toLowerCase();

  const folder = source.split("/").find((part) =>
    ["beginner", "intermediate", "internediate", "advanced"].includes(part),
  );

  const value = supplied || folder || "";

  if (value === "internediate") return "Intermediate";

  return DOCUMENT_CATEGORIES.find(
    (category) => category.toLowerCase() === value,
  ) || null;
}

function getDocumentTitle(doc) {
  if (doc.title) return doc.title;

  return String(doc.name || "")
    .split(/[\\/]/)
    .pop()
    .replace(/\.[^.]+$/, "")
    .replace(/[-_]/g, " ");
}

function getProgressDocument(name) {
  return progressData?.documents?.find((doc) => doc.name === name) || null;
}

function getDocumentProgressState(doc) {
  const item = getProgressDocument(doc.name);

  return item?.status ||
    (progressData?.current === doc.name ? "current" : "locked");
}

function getCategoryDocuments(category) {
  return loadedDocuments.filter((doc) => doc.category === category);
}

function getCurrentProgressDocument() {
  if (!progressData?.current) return null;

  return loadedDocuments.find(
    (doc) => doc.name === progressData.current,
  ) || null;
}

// -------------------------------------------------------------------------
// Document rating and feedback
// -------------------------------------------------------------------------

function ensureDocumentFeedbackStyles() {
  if (document.getElementById("documentFeedbackStyles")) return;

  const style = document.createElement("style");
  style.id = "documentFeedbackStyles";
  style.textContent = `
    .document-feedback-panel {
      margin: 22px 0 12px;
      padding: 18px;
      border: 1px solid #344154;
      border-radius: 8px;
      background: #172231;
      color: #dce6f3;
    }
    .document-feedback-panel h3 {
      margin: 0 0 12px;
      font-size: 16px;
    }
    .document-feedback-stars {
      display: flex;
      gap: 7px;
      margin: 8px 0 12px;
    }
    .document-feedback-star {
      padding: 2px;
      border: 0;
      background: transparent;
      color: #64748b;
      font-size: 27px;
      line-height: 1;
      cursor: pointer;
    }
    .document-feedback-star.active,
    .document-feedback-star:hover {
      color: #f5b942;
    }
    .document-feedback-text {
      display: block;
      width: 100%;
      min-height: 82px;
      box-sizing: border-box;
      margin: 8px 0 12px;
      padding: 10px;
      border: 1px solid #475569;
      border-radius: 5px;
      background: #0f1724;
      color: #e2e8f0;
      font: inherit;
      resize: vertical;
    }
    .document-feedback-submit {
      padding: 9px 16px;
      border: 0;
      border-radius: 5px;
      background: #2563eb;
      color: #fff;
      font-weight: 600;
      cursor: pointer;
    }
    .document-feedback-submit:disabled {
      opacity: .6;
      cursor: wait;
    }
    .document-feedback-message {
      min-height: 18px;
      margin-top: 9px;
      font-size: 12px;
      color: #aab8ca;
    }
    .document-feedback-message.error { color: #f87171; }
    .document-feedback-message.success { color: #4ade80; }
  `;

  document.head.appendChild(style);
}

async function renderDocumentFeedback(doc) {
  const content = document.getElementById("documentContent");
  if (!content || !doc) return;

  ensureDocumentFeedbackStyles();

  const panel = document.createElement("section");
  panel.className = "document-feedback-panel";

  panel.innerHTML = `
    <h3>Rate this document</h3>
    <div class="document-feedback-stars" role="radiogroup"
         aria-label="Document rating"></div>
    <label for="documentFeedbackComment">Your feedback (optional)</label>
    <textarea id="documentFeedbackComment"
              class="document-feedback-text"
              maxlength="2000"
              placeholder="Share your feedback about this document..."></textarea>
    <button type="button" class="document-feedback-submit">Submit rating</button>
    <div class="document-feedback-message" role="status" aria-live="polite"></div>
  `;

  content.appendChild(panel);

  const starsContainer = panel.querySelector(".document-feedback-stars");
  const commentInput = panel.querySelector(".document-feedback-text");
  const submitButton = panel.querySelector(".document-feedback-submit");
  const message = panel.querySelector(".document-feedback-message");

  let selectedRating = 0;

  function paintStars() {
    starsContainer.querySelectorAll("button").forEach((star) => {
      const value = Number(star.dataset.rating);
      star.classList.toggle("active", value <= selectedRating);
      star.setAttribute("aria-checked", String(value === selectedRating));
    });
  }

  for (let value = 1; value <= 5; value++) {
    const star = document.createElement("button");

    star.type = "button";
    star.className = "document-feedback-star";
    star.dataset.rating = String(value);
    star.textContent = "★";
    star.setAttribute("role", "radio");
    star.setAttribute("aria-label", `${value} out of 5 stars`);
    star.setAttribute("aria-checked", "false");

    star.addEventListener("click", () => {
      selectedRating = value;
      paintStars();
    });

    starsContainer.appendChild(star);
  }

  try {
    const query = new URLSearchParams({
      lab: CURRENT_LAB,
      name: doc.name,
    });

    const existing = await api(
      `/api/documents/feedback?${query.toString()}`,
    );

    if (!panel.isConnected || selectedDocument?.name !== doc.name) return;

    if (existing.feedback) {
      selectedRating = Number(existing.feedback.rating) || 0;
      commentInput.value = existing.feedback.feedback || "";
      paintStars();
    }
  } catch (error) {
    if (panel.isConnected) {
      message.textContent = error.message || "Unable to load saved rating.";
      message.classList.add("error");
    }
  }

  submitButton.addEventListener("click", async () => {
    if (!selectedRating) {
      message.textContent = "Select a star rating before submitting.";
      message.className = "document-feedback-message error";
      return;
    }

    submitButton.disabled = true;
    message.textContent = "Submitting...";
    message.className = "document-feedback-message";

    try {
      await api("/api/documents/feedback", {
        method: "POST",
        body: JSON.stringify({
          lab: CURRENT_LAB,
          name: doc.name,
          rating: selectedRating,
          feedback: commentInput.value.trim(),
        }),
      });

      message.textContent = "Your rating and feedback have been saved.";
      message.className = "document-feedback-message success";
    } catch (error) {
      message.textContent = error.message || "Unable to save feedback.";
      message.className = "document-feedback-message error";
    } finally {
      submitButton.disabled = false;
    }
  });
}

// -------------------------------------------------------------------------
// Document display and navigation
// -------------------------------------------------------------------------

async function displayDocumentContent(doc) {
  const content = document.getElementById("documentContent");
  if (!content || !doc) return;

  selectedDocument = doc;
  content.replaceChildren();

  const body = String(doc.content || "");

  if (!body.trim()) {
    content.textContent = "This document is empty. Add content to this file.";
  } else {
    const extension = String(doc.name || "")
      .split(".")
      .pop()
      .toLowerCase();

    if (extension === "html" || extension === "htm") {
      const iframe = document.createElement("iframe");

      iframe.className = "document-html-frame";
      iframe.title = getDocumentTitle(doc);
      iframe.setAttribute(
        "sandbox",
        "allow-scripts allow-same-origin allow-presentation allow-forms allow-popups",
      );
      iframe.setAttribute("loading", "eager");
      iframe.srcdoc = body;

      content.appendChild(iframe);
    } else if (extension === "md" || extension === "markdown") {
      content.innerHTML = markdownToHtml(body);
    } else {
      const pre = document.createElement("pre");

      pre.className = "document-text-source";
      pre.textContent = body;

      content.appendChild(pre);
    }
  }

  await renderDocumentFeedback(doc);
}

function renderDocumentCategories() {
  const countIds = {
    Beginner: "beginnerCount",
    Intermediate: "intermediateCount",
    Advanced: "advancedCount",
  };

  document.querySelectorAll(".document-category-button").forEach((button) => {
    const category = button.dataset.category;
    const docs = getCategoryDocuments(category);

    const completed = docs.filter(
      (doc) => getDocumentProgressState(doc) === "completed",
    ).length;

    button.classList.toggle("active", category === selectedCategory);
    button.disabled = false;

    const count = document.getElementById(countIds[category]);

    if (count) {
      count.textContent = `${completed}/${docs.length}`;
    }
  });
}

function renderDocumentList() {
  const list = document.getElementById("documentList");
  if (!list) return;

  list.replaceChildren();

  const docs = getCategoryDocuments(selectedCategory);

  if (!docs.length) {
    const empty = document.createElement("div");
    empty.className = "document-empty";
    empty.textContent = `No ${selectedCategory} documents found.`;
    list.appendChild(empty);
    return;
  }

  docs.forEach((doc, index) => {
    const state = getDocumentProgressState(doc);
    const completed = state === "completed";
    const locked = state === "locked";

    const item = document.createElement("button");
    item.type = "button";
    item.dataset.documentName = doc.name;

    item.className = [
      "document-list-item",
      completed ? "completed" : "",
      state === "current" ? "current" : "",
      locked ? "locked" : "",
      selectedDocument?.name === doc.name ? "selected" : "",
    ].filter(Boolean).join(" ");

    item.disabled = locked;

    const number = document.createElement("span");
    number.className = "document-number";
    number.textContent = String(index + 1);

    const title = document.createElement("span");
    title.className = "document-item-title";
    title.textContent = getDocumentTitle(doc);

    const status = document.createElement("span");
    status.className = "document-item-status";
    status.textContent = completed
      ? "Completed"
      : locked
        ? "Locked"
        : "Available";

    item.append(number, title, status);

    item.addEventListener("click", async () => {
      if (locked) return;

      selectedDocument = doc;
      await displayDocumentContent(doc);
      renderDocuments();
    });

    list.appendChild(item);
  });
}

function renderDocuments() {
  renderDocumentCategories();
  renderDocumentList();
}

async function displayCurrentDocument() {
  const current = getCurrentProgressDocument();

  if (current) {
    selectedCategory = current.category || selectedCategory;
    selectedDocument = current;

    await displayDocumentContent(current);
    renderDocuments();
    return;
  }

  const content = document.getElementById("documentContent");

  if (content) {
    content.textContent = loadedDocuments.length
      ? "All Shell Scripting documents have been completed."
      : "No Shell Scripting documentation files found in documents/shell_scripting.";
  }

  selectedDocument = null;
  renderDocuments();
}

async function loadDocuments(options = {}) {
  const content = document.getElementById("documentContent");

  if (!content || documentLoadInProgress) return;

  documentLoadInProgress = true;

  const preserveSelection = options.preserveSelection !== false;
  const previousSelection = preserveSelection
    ? selectedDocument?.name
    : null;

  try {
    const data = await api("/api/shell_scripting/documents");

    if (!Array.isArray(data.documents)) {
      throw new Error("Invalid document response.");
    }

    loadedDocuments = data.documents
      .map((doc) => ({
        ...doc,
        category: getDocumentCategory(doc),
      }))
      .filter((doc) => doc.category !== null);

    if (!loadedDocuments.length) {
      selectedDocument = null;
      content.textContent =
        "No Shell Scripting documentation files found in documents/shell_scripting.";
      renderDocuments();
      return;
    }

    const preferred = loadedDocuments.find(
      (doc) => doc.name === previousSelection,
    );

    const current = getCurrentProgressDocument();

    const target =
      (preferred && getDocumentProgressState(preferred) !== "locked"
        ? preferred
        : null) ||
      current ||
      loadedDocuments.find(
        (doc) => getDocumentProgressState(doc) === "current",
      ) ||
      loadedDocuments.find(
        (doc) => getDocumentProgressState(doc) !== "locked",
      ) ||
      loadedDocuments[0];

    if (target) {
      selectedCategory = target.category;
      selectedDocument = target;
      await displayDocumentContent(target);
    }

    renderDocuments();
  } catch (error) {
    content.textContent =
      `Unable to load Shell Scripting documents: ${error.message}`;
  } finally {
    documentLoadInProgress = false;
  }
}

// -------------------------------------------------------------------------
// Progress
// -------------------------------------------------------------------------

function setProgressMessage(text, kind) {
  const message = document.getElementById("progressMessage");
  if (!message) return;

  message.textContent = text || "";
  message.className = `progress-message${kind ? ` ${kind}` : ""}`;
}

function renderProgress(data) {
  if (!data || typeof data !== "object") return;

  progressData = data;

  const bar = document.getElementById("progressBar");
  const percent = document.getElementById("progressPercent");
  const count = document.getElementById("progressCount");
  const checkButton = document.getElementById("progressCheckBtn");

  const total = Number(data.total ?? data.documents?.length ?? 0);

  const completed = Number(
    data.completed ??
    data.documents?.filter((doc) => doc.status === "completed").length ??
    0,
  );

  const percentage = Number(
    data.percent ?? (total ? (completed / total) * 100 : 0),
  );

  if (bar) bar.style.width = `${percentage}%`;
  if (percent) percent.textContent = `${Math.round(percentage)}%`;
  if (count) count.textContent = `${completed} / ${total} completed`;

  const current = getCurrentProgressDocument();

  if (checkButton) {
    checkButton.disabled =
      progressBusy || !current || Boolean(data.complete);

    checkButton.textContent = data.complete
      ? "All documents completed"
      : "Mark complete";
  }

  const progressTrack = document.querySelector(
    ".progress-topbar .progress-track",
  );

  if (progressTrack) {
    progressTrack.setAttribute("aria-valuenow", String(percentage));
  }

  renderDocuments();
}

async function loadProgress() {
  if (progressBusy) return null;

  try {
    const data = await api(labEndpoint("/progress"));
    renderProgress(data);
    return data;
  } catch (error) {
    setProgressMessage(error.message, "error");
    return null;
  }
}

async function completeCurrentDocument() {
  if (progressBusy || !progressData?.current) return;

  const button = document.getElementById("progressCheckBtn");
  const name = progressData.current;

  progressBusy = true;
  setProgressMessage("", "");
  setLoading(button, true, "Completing...");

  try {
    const data = await api(labEndpoint("/progress/complete"), {
      method: "POST",
      body: JSON.stringify({ name }),
    });

    renderProgress(data);

    await loadDocuments({ preserveSelection: false });

    setProgressMessage(
      data.complete
        ? "All documents completed."
        : "Document completed. Next document unlocked.",
      "success",
    );
  } catch (error) {
    setProgressMessage(error.message, "error");
    await loadProgress();
  } finally {
    progressBusy = false;
    setLoading(button, false);

    if (progressData) {
      renderProgress(progressData);
    }
  }
}

async function resetProgress() {
  if (progressBusy) return;

  if (!confirm("Reset progress and lock all documents except the first?")) {
    return;
  }

  const button = document.getElementById("progressResetBtn");

  progressBusy = true;
  setLoading(button, true, "Resetting...");
  setProgressMessage("", "");

  try {
    const data = await api(labEndpoint("/progress/reset"), {
      method: "POST",
    });

    renderProgress(data);

    selectedCategory = "Beginner";
    selectedDocument = null;

    await loadDocuments({ preserveSelection: false });

    setProgressMessage("Progress reset.", "success");
  } catch (error) {
    setProgressMessage(error.message, "error");
  } finally {
    progressBusy = false;
    setLoading(button, false);

    if (progressData) {
      renderProgress(progressData);
    }
  }
}

// -------------------------------------------------------------------------
// Category navigation
// -------------------------------------------------------------------------

document.querySelectorAll(".document-category-button").forEach((button) => {
  button.addEventListener("click", async () => {
    selectedCategory = button.dataset.category;

    const docs = getCategoryDocuments(selectedCategory);

    const selected =
      docs.find(
        (doc) =>
          doc.name === selectedDocument?.name &&
          getDocumentProgressState(doc) !== "locked",
      ) ||
      docs.find((doc) => getDocumentProgressState(doc) === "current") ||
      docs.find((doc) => getDocumentProgressState(doc) === "completed") ||
      docs.find((doc) => getDocumentProgressState(doc) !== "locked");

    if (selected) {
      selectedDocument = selected;
      await displayDocumentContent(selected);
    } else {
      selectedDocument = null;

      const content = document.getElementById("documentContent");
      if (content) {
        content.textContent = `No available ${selectedCategory} documents.`;
      }
    }

    renderDocuments();
  });
});

// -------------------------------------------------------------------------
// Lab actions
// -------------------------------------------------------------------------

async function clusterAction(action) {
  const buttonId =
    action === "create"
      ? "createClusterBtn"
      : action === "stop"
        ? "stopClusterBtn"
        : "destroyClusterBtn";

  const button = document.getElementById(buttonId);

  if (
    action === "destroy" &&
    !confirm("Destroy the Shell Scripting lab and its network?")
  ) {
    return;
  }

  if (action === "create") {
    showCreatingMessage();
    startFastConnectionCheck();
  }

  setLoading(
    button,
    true,
    action === "create" ? "Creating..." : "Working...",
  );

  try {
    const payload = action === "create" ? { sid: socket.id } : undefined;

    await api(labEndpoint(`/${action}`), {
      method: "POST",
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });

    if (action === "create") {
      playSound(startSound);
      startCountdown(DEFAULT_LAB_DURATION_SECONDS);
    }

    if (action === "stop" || action === "destroy") {
      playSound(stopSound);

      clearInterval(fastConnectionCheck);
      fastConnectionCheck = null;

      clearCountdown();
      await closeTerminalSession(activeContainer);

      labCreatingMessageShown = false;
    }

    if (action === "destroy") {
      clearTerminalScreen(activeContainer);
    }

    await refreshStatus();
  } catch (error) {
    alert(error.message);

    if (action === "create") {
      clearInterval(fastConnectionCheck);
      fastConnectionCheck = null;
      clearCountdown();
      labCreatingMessageShown = false;
    }
  } finally {
    setLoading(button, false);
    await refreshStatus();
  }
}

// -------------------------------------------------------------------------
// Event listeners
// -------------------------------------------------------------------------

document.getElementById("hostsButton")?.addEventListener("click", () => {
  document.getElementById("hostsButton").classList.add("selected");
  document.getElementById("documentsButton")?.classList.remove("selected");

  document.getElementById("terminalPanel")?.scrollIntoView({
    behavior: "smooth",
    block: "start",
  });

  terminals[activeContainer]?.focus();
});

document.getElementById("documentsButton")?.addEventListener("click", async () => {
  document.getElementById("documentsButton").classList.add("selected");
  document.getElementById("hostsButton")?.classList.remove("selected");

  await loadProgress();
  await loadDocuments({ preserveSelection: true });

  document.getElementById("documentsPanel")?.scrollIntoView({
    behavior: "smooth",
    block: "start",
  });
});

document.getElementById("createClusterBtn")
  ?.addEventListener("click", () => clusterAction("create"));

document.getElementById("stopClusterBtn")
  ?.addEventListener("click", () => clusterAction("stop"));

document.getElementById("destroyClusterBtn")
  ?.addEventListener("click", () => clusterAction("destroy"));

document.getElementById("refreshBtn")
  ?.addEventListener("click", refreshStatus);

document.getElementById("progressCheckBtn")
  ?.addEventListener("click", completeCurrentDocument);

document.getElementById("progressResetBtn")
  ?.addEventListener("click", resetProgress);

document.getElementById("startBtn")?.addEventListener("click", async () => {
  try {
    await api(
      labEndpoint(`/containers/${encodeURIComponent(activeContainer)}/start`),
      { method: "POST" },
    );

    playSound(startSound);
    await refreshStatus();
    await connectTerminal(activeContainer);
  } catch (error) {
    alert(error.message);
  }
});

document.getElementById("stopBtn")?.addEventListener("click", async () => {
  try {
    await api(
      labEndpoint(`/containers/${encodeURIComponent(activeContainer)}/stop`),
      { method: "POST" },
    );

    playSound(stopSound);
    await closeTerminalSession(activeContainer);
    await refreshStatus();
  } catch (error) {
    alert(error.message);
  }
});

document.getElementById("deleteBtn")?.addEventListener("click", async () => {
  if (!confirm(`Destroy ${activeContainer}?`)) return;

  try {
    await api(
      labEndpoint(`/containers/${encodeURIComponent(activeContainer)}`),
      { method: "DELETE" },
    );

    playSound(stopSound);
    await closeTerminalSession(activeContainer);
    clearTerminalScreen(activeContainer);
    await refreshStatus();
  } catch (error) {
    alert(error.message);
  }
});

terminalElement?.addEventListener("click", () => {
  terminals[activeContainer]?.focus();
});

// -------------------------------------------------------------------------
// Workspace controls
// -------------------------------------------------------------------------

(function initializeWorkspaceControls() {
  const workspace = document.getElementById("workspace");
  const horizontalSplitter = document.getElementById("horizontalSplitter");
  const verticalSplitter = document.getElementById("verticalSplitter");

  const terminalMaximizeBtn = document.getElementById("terminalMaximizeBtn");
  const documentMaximizeBtn = document.getElementById("documentMaximizeBtn");

  const terminalPanel = document.getElementById("terminalPanel");
  const documentsPanel = document.getElementById("documentsPanel");

  if (!workspace) return;

  let maximizedPanel = null;

  function fitTerminal() {
    requestAnimationFrame(resizeActiveTerminal);
  }

  function setMaximized(panel) {
    const alreadyMaximized = maximizedPanel === panel;

    workspace.classList.remove(
      "terminal-maximized",
      "documents-maximized",
    );

    maximizedPanel = alreadyMaximized ? null : panel;

    if (maximizedPanel) {
      workspace.classList.add(
        maximizedPanel === "terminal"
          ? "terminal-maximized"
          : "documents-maximized",
      );
    }

    if (terminalMaximizeBtn) {
      terminalMaximizeBtn.title =
        maximizedPanel === "terminal"
          ? "Restore terminal layout"
          : "Maximize terminal";

      terminalMaximizeBtn.setAttribute(
        "aria-label",
        terminalMaximizeBtn.title,
      );
    }

    if (documentMaximizeBtn) {
      documentMaximizeBtn.title =
        maximizedPanel === "documents"
          ? "Restore document layout"
          : "Maximize documents";

      documentMaximizeBtn.setAttribute(
        "aria-label",
        documentMaximizeBtn.title,
      );
    }

    fitTerminal();
  }

  terminalMaximizeBtn?.addEventListener("click", () => {
    setMaximized("terminal");
  });

  documentMaximizeBtn?.addEventListener("click", () => {
    setMaximized("documents");
  });

  if (horizontalSplitter && terminalPanel && documentsPanel) {
    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    horizontalSplitter.addEventListener("pointerdown", (event) => {
      if (maximizedPanel || window.innerWidth <= 850) return;

      dragging = true;
      startX = event.clientX;
      startWidth = terminalPanel.getBoundingClientRect().width;

      horizontalSplitter.setPointerCapture(event.pointerId);
      document.body.classList.add("resizing-horizontal");
      event.preventDefault();
    });

    horizontalSplitter.addEventListener("pointermove", (event) => {
      if (!dragging || maximizedPanel) return;

      const bounds = workspace.getBoundingClientRect();
      const splitterWidth = horizontalSplitter.getBoundingClientRect().width;
      const availableWidth = bounds.width - 32 - splitterWidth;

      const minWidth = 220;
      const maxWidth = availableWidth - minWidth;

      const leftWidth = Math.max(
        minWidth,
        Math.min(maxWidth, startWidth + event.clientX - startX),
      );

      workspace.style.setProperty("--terminal-width", `${leftWidth}px`);
      workspace.style.setProperty(
        "--documents-width",
        `${availableWidth - leftWidth}px`,
      );

      fitTerminal();
    });

    function stopHorizontalDragging() {
      dragging = false;
      document.body.classList.remove("resizing-horizontal");
      fitTerminal();
    }

    horizontalSplitter.addEventListener("pointerup", stopHorizontalDragging);
    horizontalSplitter.addEventListener("pointercancel", stopHorizontalDragging);
    horizontalSplitter.addEventListener("lostpointercapture", stopHorizontalDragging);

    horizontalSplitter.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;

      event.preventDefault();

      const bounds = workspace.getBoundingClientRect();
      const splitterWidth = horizontalSplitter.getBoundingClientRect().width;
      const availableWidth = bounds.width - splitterWidth - 32;
      const minWidth = 220;
      const maxWidth = availableWidth - minWidth;
      const current = terminalPanel.getBoundingClientRect().width;

      const next = Math.max(
        minWidth,
        Math.min(
          maxWidth,
          current + (event.key === "ArrowRight" ? 20 : -20),
        ),
      );

      workspace.style.setProperty("--terminal-width", `${next}px`);
      workspace.style.setProperty(
        "--documents-width",
        `${availableWidth - next}px`,
      );

      fitTerminal();
    });
  }

  if (verticalSplitter) {
    let dragging = false;
    let startY = 0;
    let startHeight = 0;

    verticalSplitter.addEventListener("pointerdown", (event) => {
      if (maximizedPanel) return;

      dragging = true;
      startY = event.clientY;
      startHeight = workspace.getBoundingClientRect().height;

      verticalSplitter.setPointerCapture(event.pointerId);
      document.body.classList.add("resizing-vertical");
      event.preventDefault();
    });

    verticalSplitter.addEventListener("pointermove", (event) => {
      if (!dragging || maximizedPanel) return;

      const newHeight = Math.max(
        300,
        startHeight + event.clientY - startY,
      );

      workspace.style.height = `${newHeight}px`;
      fitTerminal();
    });

    function stopVerticalDragging() {
      dragging = false;
      document.body.classList.remove("resizing-vertical");
      fitTerminal();
    }

    verticalSplitter.addEventListener("pointerup", stopVerticalDragging);
    verticalSplitter.addEventListener("pointercancel", stopVerticalDragging);
    verticalSplitter.addEventListener("lostpointercapture", stopVerticalDragging);

    verticalSplitter.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;

      event.preventDefault();

      const currentHeight = workspace.getBoundingClientRect().height;
      const adjustment = event.key === "ArrowDown" ? 20 : -20;

      workspace.style.height = `${Math.max(300, currentHeight + adjustment)}px`;
      fitTerminal();
    });
  }

  window.addEventListener("resize", fitTerminal);
})();

// -------------------------------------------------------------------------
// Socket events
// -------------------------------------------------------------------------

socket.on("cluster_complete", async (data) => {
  if (data.lab && data.lab !== CURRENT_LAB) return;

  if (data.success) {
    showReadyMessage();
    await refreshStatus();
    await connectTerminal(activeContainer);
  } else {
    clearInterval(fastConnectionCheck);
    fastConnectionCheck = null;

    labCreatingMessageShown = false;
    clearCountdown();

    await refreshStatus();
  }

  alert(
    data.message ||
    (data.success ? "Lab created." : "Creation failed."),
  );
});

socket.on("cluster_expired", async (data) => {
  if (data.lab && data.lab !== CURRENT_LAB) return;

  clearInterval(fastConnectionCheck);
  fastConnectionCheck = null;

  clearCountdown();
  labCreatingMessageShown = false;

  playSound(stopSound);

  await closeTerminalSession(activeContainer);
  clearTerminalScreen(activeContainer);
  await refreshStatus();

  alert(data.message || "The lab has expired.");
});

socket.on("connect", refreshStatus);
// -------------------------------------------------------------------------
// DOCUMENT RATING AND FEEDBACK
// ------
function ensureDocumentFeedbackStyles() {
  if (document.getElementById("documentFeedbackStyles")) return;

  const style = document.createElement("style");
  style.id = "documentFeedbackStyles";

  style.textContent = `
    .document-feedback-panel {
      margin: 22px 0 12px;
      padding: 18px;
      border: 1px solid #344154;
      border-radius: 8px;
      background: #172231;
      color: #dce6f3;
    }

    .document-feedback-panel h3 {
      margin: 0 0 12px;
      font-size: 16px;
    }

    .document-feedback-stars {
      display: flex;
      gap: 7px;
      margin: 8px 0 12px;
    }

    .document-feedback-star {
      padding: 2px;
      border: 0;
      background: transparent;
      color: #64748b;
      font-size: 27px;
      line-height: 1;
      cursor: pointer;
    }

    .document-feedback-star.active,
    .document-feedback-star:hover {
      color: #f5b942;
    }

    .document-feedback-text {
      display: block;
      width: 100%;
      min-height: 82px;
      box-sizing: border-box;
      margin: 8px 0 12px;
      padding: 10px;
      border: 1px solid #475569;
      border-radius: 5px;
      background: #0f1724;
      color: #e2e8f0;
      font: inherit;
      resize: vertical;
    }

    .document-feedback-submit {
      padding: 9px 16px;
      border: 0;
      border-radius: 5px;
      background: #2563eb;
      color: #fff;
      font-weight: 600;
      cursor: pointer;
    }

    .document-feedback-submit:disabled {
      opacity: .6;
      cursor: wait;
    }

    .document-feedback-message {
      min-height: 18px;
      margin-top: 9px;
      font-size: 12px;
      color: #aab8ca;
    }

    .document-feedback-message.error {
      color: #f87171;
    }

    .document-feedback-message.success {
      color: #4ade80;
    }
  `;

  document.head.appendChild(style);
}

async function renderDocumentFeedback(doc) {
  const content = document.getElementById("documentContent");

  if (!content || !doc) return;

  ensureDocumentFeedbackStyles();

  const panel = document.createElement("section");
  panel.className = "document-feedback-panel";

  panel.innerHTML = `
    <h3>Rate this document</h3>

    <div class="document-feedback-stars"
         role="radiogroup"
         aria-label="Document rating"></div>

    <label for="documentFeedbackComment">
      Your feedback (optional)
    </label>

    <textarea
      id="documentFeedbackComment"
      class="document-feedback-text"
      maxlength="2000"
      placeholder="Share your feedback about this document..."></textarea>

    <button type="button" class="document-feedback-submit">
      Submit rating
    </button>

    <div class="document-feedback-message"
         role="status"
         aria-live="polite"></div>
  `;

  content.appendChild(panel);

  const starsContainer =
    panel.querySelector(".document-feedback-stars");

  const commentInput =
    panel.querySelector(".document-feedback-text");

  const submitButton =
    panel.querySelector(".document-feedback-submit");

  const message =
    panel.querySelector(".document-feedback-message");

  let selectedRating = 0;

  function paintStars() {
    starsContainer.querySelectorAll("button").forEach(star => {
      const value = Number(star.dataset.rating);

      star.classList.toggle("active", value <= selectedRating);
      star.setAttribute(
        "aria-checked",
        String(value === selectedRating)
      );
    });
  }

  for (let value = 1; value <= 5; value++) {
    const star = document.createElement("button");

    star.type = "button";
    star.className = "document-feedback-star";
    star.dataset.rating = String(value);
    star.textContent = "★";
    star.setAttribute("role", "radio");
    star.setAttribute("aria-label", `${value} out of 5 stars`);
    star.setAttribute("aria-checked", "false");

    star.addEventListener("click", () => {
      selectedRating = value;
      paintStars();
    });

    starsContainer.appendChild(star);
  }

  try {
    const query = new URLSearchParams({
      lab: CURRENT_LAB,
      name: doc.name
    });

    const existing = await api(
      `/api/documents/feedback?${query.toString()}`
    );

    if (!panel.isConnected || selectedDocument?.name !== doc.name) {
      return;
    }

    if (existing.feedback) {
      selectedRating = Number(existing.feedback.rating) || 0;
      commentInput.value = existing.feedback.feedback || "";
      paintStars();
    }
  } catch (error) {
    if (panel.isConnected) {
      message.textContent =
        error.message || "Unable to load saved rating.";

      message.classList.add("error");
    }
  }

  submitButton.addEventListener("click", async () => {
    if (!selectedRating) {
      message.textContent =
        "Select a star rating before submitting.";

      message.className = "document-feedback-message error";
      return;
    }

    submitButton.disabled = true;
    message.textContent = "Submitting...";
    message.className = "document-feedback-message";

    try {
      await api("/api/documents/feedback", {
        method: "POST",
        body: JSON.stringify({
          lab: CURRENT_LAB,
          name: doc.name,
          rating: selectedRating,
          feedback: commentInput.value.trim()
        })
      });

      message.textContent =
        "Your rating and feedback have been saved.";

      message.className =
        "document-feedback-message success";

    } catch (error) {
      message.textContent =
        error.message || "Unable to save feedback.";

      message.className =
        "document-feedback-message error";

    } finally {
      submitButton.disabled = false;
    }
  });
}
// -------------------------------------------------------------------------
// Initialization
// -------------------------------------------------------------------------

restoreTimerExpiry();

createLocalTerminal(activeContainer);
showActiveTerminal();

refreshStatus();
loadProgress();
loadDocuments({ preserveSelection: false });

setInterval(renderTimer, 1000);
setInterval(refreshStatus, 10000);
setInterval(loadProgress, 5000);

window.addEventListener("beforeunload", () => {
  saveTerminalState(activeContainer);
});
