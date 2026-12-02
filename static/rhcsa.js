"use strict";

const socket = io({ transports: ["polling"] });

const CURRENT_LAB = "rhcsa";
const HOSTS = ["rhcsa-server"];

const startSound = new Audio("/static/sounds/start_sound.mp3");
const stopSound = new Audio("/static/sounds/stop_sound.mp3");

const DEFAULT_LAB_DURATION_SECONDS = 3600;
const TERMINAL_POLL_INTERVAL_MS = 50;
const INPUT_FLUSH_DELAY_MS = 5;
const MAX_STORED_TERMINAL_OUTPUT = 300000;

const STORAGE_PREFIX = `vm-lab-${CURRENT_LAB}`;
const TIMER_STORAGE_KEY = `${STORAGE_PREFIX}-expiry`;
const TERMINAL_SESSION_STORAGE_KEY = `${STORAGE_PREFIX}-terminal-sessions`;
const TERMINAL_OUTPUT_STORAGE_KEY = `${STORAGE_PREFIX}-terminal-output`;

const CATEGORY_ORDER = ["Beginner", "Intermediate", "Advanced"];

const terminalElement = document.getElementById("terminal");
const terminalState = document.getElementById("terminalState");
const hostStatus = document.getElementById("hostStatus");

let activeContainer = HOSTS[0];
let expiryTimestamp = null;
let statusRefreshInProgress = false;
let labCreatedLocally = false;
let resizing = false;
let labReadyForTerminal = false;
let labBusyMessageActive = false;

let loadedDocuments = [];
let selectedDocument = null;
let selectedCategory = "Beginner";
let progressData = null;
let progressBusy = false;
let documentSelectionVersion = 0;

const terminals = {};
const fitAddons = {};
const terminalSessions = {};
const pollTimers = {};
const inputQueues = {};
const inputFlushTimers = {};
const pollingInProgress = {};
const connectingNow = {};
const busyBannerShown = {};

const labEndpoint = path => `/api/${CURRENT_LAB}${path}`;

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

function playSound(sound) {
  sound.currentTime = 0;
  sound.play().catch(() => {});
}

function readStorage(key, fallback = null) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}

function removeStorage(key) {
  try {
    localStorage.removeItem(key);
  } catch (_) {}
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });

  const data = await response.json().catch(() => ({
    success: false,
    error: `HTTP ${response.status}`
  }));

  if (!response.ok || data.success === false) {
    throw new Error(
      data.error || data.stderr || data.stdout || `HTTP ${response.status}`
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
// Terminal storage
// -------------------------------------------------------------------------

function getSavedTerminalSessions() {
  return readStorage(TERMINAL_SESSION_STORAGE_KEY, {});
}

function saveTerminalSession(host, sessionId) {
  const sessions = getSavedTerminalSessions();
  sessions[host] = sessionId;
  writeStorage(TERMINAL_SESSION_STORAGE_KEY, sessions);
}

function removeSavedTerminalSession(host) {
  const sessions = getSavedTerminalSessions();
  delete sessions[host];
  writeStorage(TERMINAL_SESSION_STORAGE_KEY, sessions);
}

function getSavedTerminalOutput() {
  const history = readStorage(TERMINAL_OUTPUT_STORAGE_KEY, {});

  return history && typeof history === "object" && !Array.isArray(history)
    ? history
    : {};
}

function saveTerminalOutput(host, output) {
  const history = getSavedTerminalOutput();

  let previous = history[host] || "";
  previous += output;

  if (previous.length > MAX_STORED_TERMINAL_OUTPUT) {
    previous = previous.slice(-MAX_STORED_TERMINAL_OUTPUT);
  }

  history[host] = previous;
  writeStorage(TERMINAL_OUTPUT_STORAGE_KEY, history);
}

function restoreTerminalOutput(host) {
  const history = getSavedTerminalOutput();
  const output = history[host];

  if (output && terminals[host]) {
    terminals[host].write(output);
  }
}

function clearSavedTerminalOutput(host) {
  const history = getSavedTerminalOutput();
  delete history[host];
  writeStorage(TERMINAL_OUTPUT_STORAGE_KEY, history);
}

function writeTerminal(host, output, persist = true) {
  if (!output || !terminals[host]) return;

  terminals[host].write(output);

  if (persist) {
    saveTerminalOutput(host, output);
  }
}

// -------------------------------------------------------------------------
// Terminal initialization
// -------------------------------------------------------------------------

function createLocalTerminal(host) {
  if (terminals[host]) return;

  const terminal = new Terminal({
    cursorBlink: true,
    convertEol: true,
    scrollback: 5000,
    fontSize: 13,
    fontFamily: "Consolas, 'Courier New', monospace",
    theme: {
      background: "#080d18",
      foreground: "#e5edf7",
      cursor: "#82aaff"
    }
  });

  const FitAddonClass = window.FitAddon?.FitAddon;
  let fit;

  if (typeof FitAddonClass === "function") {
    fit = new FitAddonClass();
    terminal.loadAddon(fit);
  } else {
    fit = { fit: () => {} };
  }

  terminal.open(terminalElement);

  terminal.attachCustomKeyEventHandler(event => {
    if (event.type !== "keydown") return true;

    const isCtrl = event.ctrlKey || event.metaKey;
    if (!isCtrl) return true;

    const key = event.key.toLowerCase();

    if (key === "c" && terminal.hasSelection()) {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(terminal.getSelection()).catch(() => {});
      }

      terminal.clearSelection();
      return false;
    }

    if (key === "v") {
      if (navigator.clipboard?.readText) {
        navigator.clipboard.readText()
          .then(text => {
            if (text) terminal.paste(text);
          })
          .catch(() => {});
      }

      return false;
    }

    return true;
  });

  terminals[host] = terminal;
  fitAddons[host] = fit;
  inputQueues[host] = "";
  pollingInProgress[host] = false;

  terminal.onData(data => {
    if (!terminalSessions[host] || !labReadyForTerminal) return;

    inputQueues[host] += data;

    if (!inputFlushTimers[host]) {
      inputFlushTimers[host] = setTimeout(() => {
        inputFlushTimers[host] = null;
        flushTerminalInput(host);
      }, INPUT_FLUSH_DELAY_MS);
    }
  });

  terminal.onResize(size => {
    const sessionId = terminalSessions[host];
    if (!sessionId) return;

    fetch(`/api/terminal/${sessionId}/resize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cols: size.cols,
        rows: size.rows
      })
    }).catch(() => {});
  });

  terminal.write("\x1b[?25l");
}

async function flushTerminalInput(host) {
  const sessionId = terminalSessions[host];

  if (!sessionId || !inputQueues[host]) return;

  const data = inputQueues[host];
  inputQueues[host] = "";

  try {
    const response = await fetch(`/api/terminal/${sessionId}/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data })
    });

    if (!response.ok) throw new Error("Terminal input failed.");
  } catch (_) {
    if (terminalSessions[host] === sessionId) {
      inputQueues[host] = data + inputQueues[host];
    }
  }

  if (inputQueues[host] && terminalSessions[host]) {
    inputFlushTimers[host] = setTimeout(() => {
      inputFlushTimers[host] = null;
      flushTerminalInput(host);
    }, INPUT_FLUSH_DELAY_MS);
  }
}

function updateTerminalStateLabel() {
  if (!terminalState) return;

  if (terminalSessions[activeContainer]) {
    terminalState.textContent = "Connected";
    terminalState.className = "terminal-state online";
  } else if (labBusyMessageActive) {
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

  restoreTerminalOutput(activeContainer);

  terminalState.textContent = terminalSessions[activeContainer]
    ? "Connected"
    : "Not connected";

  terminalState.className = terminalSessions[activeContainer]
    ? "terminal-state online"
    : "terminal-state";

  updateTerminalStateLabel();
}

function writeBusyBanner(kind) {
  const text = kind === "creating"
    ? "Creating RHCSA lab......"
    : "Setting up RHCSA lab.\nPreparing the RHCSA Labt.\nThis can take a few minutes.";

  HOSTS.forEach(host => {
    createLocalTerminal(host);

    if (busyBannerShown[host] === kind) return;

    busyBannerShown[host] = kind;

    writeTerminal(
      host,
      `\r\n\x1b[33m[lab] ${text}\x1b[0m\r\n` +
      "\x1b[33m[lab] The terminal will connect automatically when the lab is ready.\x1b[0m\r\n"
    );
  });

  labBusyMessageActive = true;
  updateTerminalStateLabel();
}

function writeReadyBanner() {
  HOSTS.forEach(host => {
    if (!busyBannerShown[host]) return;

    createLocalTerminal(host);

    writeTerminal(
      host,
      "\r\n\x1b[32m[lab] Setup complete. Connecting...\x1b[0m\r\n"
    );

    delete busyBannerShown[host];
  });

  labBusyMessageActive = false;
}

function connectAllHosts() {
  HOSTS.forEach(connectTerminal);
}

async function connectTerminal(host) {
  createLocalTerminal(host);

  if (terminalSessions[host] || connectingNow[host]) return;

  if (!labReadyForTerminal) {
    if (host === activeContainer) updateTerminalStateLabel();
    return;
  }

  connectingNow[host] = true;

  try {
    const savedSessions = getSavedTerminalSessions();
    const savedSessionId = savedSessions[host];

    if (savedSessionId) {
      try {
        const response = await fetch(`/api/terminal/${savedSessionId}/read`, {
          cache: "no-store"
        });

        if (response.ok) {
          const data = await response.json();

          if (!data.closed) {
            terminalSessions[host] = savedSessionId;

            if (data.output) writeTerminal(host, data.output);

            if (host === activeContainer) {
              terminalState.textContent = "Connected";
              terminalState.className = "terminal-state online";
            }

            terminals[host].write("\x1b[?25h");
            pollTerminal(host);
            resizeActiveTerminal();
            return;
          }
        }
      } catch (_) {}

      removeSavedTerminalSession(host);
    }

    const data = await api(labEndpoint("/terminal/open"), {
      method: "POST",
      body: JSON.stringify({ host })
    });

    terminalSessions[host] = data.session_id;
    saveTerminalSession(host, data.session_id);

    terminals[host].write("\x1b[?25h");

    if (host === activeContainer) {
      terminalState.textContent = "Connected";
      terminalState.className = "terminal-state online";
      terminals[host].focus();
    }

    pollTerminal(host);
    resizeActiveTerminal();
  } catch (_) {
    if (host === activeContainer) {
      terminalState.textContent = "Connection failed";
      terminalState.className = "terminal-state error";
    }
  } finally {
    connectingNow[host] = false;
  }
}

async function pollTerminal(host) {
  const sessionId = terminalSessions[host];

  if (!sessionId || !terminals[host] || pollingInProgress[host]) return;

  pollingInProgress[host] = true;

  try {
    const response = await fetch(`/api/terminal/${sessionId}/read`, {
      cache: "no-store"
    });

    const data = await response.json();

    if (data.output) writeTerminal(host, data.output);

    if (data.closed || !response.ok) {
      clearTimeout(pollTimers[host]);
      delete pollTimers[host];

      delete terminalSessions[host];
      removeSavedTerminalSession(host);

      if (host === activeContainer) {
        terminalState.textContent = "Session closed";
        terminalState.className = "terminal-state";
        terminals[host].write("\x1b[?25l");
        terminals[host].blur();
      }

      return;
    }
  } catch (_) {
  } finally {
    pollingInProgress[host] = false;
  }

  if (terminalSessions[host] === sessionId) {
    pollTimers[host] = setTimeout(
      () => pollTerminal(host),
      TERMINAL_POLL_INTERVAL_MS
    );
  }
}

async function closeTerminalSession(host) {
  const sessionId = terminalSessions[host];

  clearTimeout(pollTimers[host]);
  clearTimeout(inputFlushTimers[host]);

  delete pollTimers[host];
  delete inputFlushTimers[host];

  inputQueues[host] = "";

  if (sessionId) {
    try {
      await fetch(`/api/terminal/${sessionId}`, { method: "DELETE" });
    } catch (_) {}
  }

  delete terminalSessions[host];
  removeSavedTerminalSession(host);

  if (terminals[host]) {
    terminals[host].reset();
    terminals[host].write("\x1b[?25l");
    terminals[host].blur();
  }
}

function clearTerminalDisplay(host) {
  clearTimeout(pollTimers[host]);
  clearTimeout(inputFlushTimers[host]);

  delete pollTimers[host];
  delete inputFlushTimers[host];

  inputQueues[host] = "";
  delete terminalSessions[host];

  removeSavedTerminalSession(host);
  clearSavedTerminalOutput(host);

  if (terminals[host]) {
    terminals[host].reset();
    terminals[host].write("\x1b[?25l");
    terminals[host].blur();
  }
}

function clearAllTerminalDisplays() {
  HOSTS.forEach(host => {
    clearTerminalDisplay(host);
    delete busyBannerShown[host];
  });

  labReadyForTerminal = false;
  labBusyMessageActive = false;

  if (terminalState) {
    terminalState.textContent = "Not connected";
    terminalState.className = "terminal-state";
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
      terminals[activeContainer].rows - 1
    );
  } catch (_) {}
}

function setActiveHost(host) {
  if (!HOSTS.includes(host)) return;

  activeContainer = host;

  document.querySelectorAll(".host-item").forEach(button => {
    button.classList.toggle(
      "selected",
      button.dataset.container === host
    );
  });

  const title = document.getElementById("activeHostTitle");
  const subtitle = document.getElementById("activeHostSubtitle");
  const description = document.getElementById("terminalDescription");

  if (title) title.textContent = "RHCSA Server";
  if (subtitle) subtitle.textContent = "Rocky Linux terminal";
  if (description) description.textContent = "RHCSA practice terminal";

  showActiveTerminal();
  connectTerminal(host);
}

// -------------------------------------------------------------------------
// Persistent timer
// -------------------------------------------------------------------------

function saveTimerExpiry(timestamp) {
  if (timestamp === null) {
    removeStorage(TIMER_STORAGE_KEY);
    return;
  }

  writeStorage(TIMER_STORAGE_KEY, timestamp);
}

function restoreTimerExpiry() {
  const savedExpiry = readStorage(TIMER_STORAGE_KEY, null);

  if (Number.isFinite(Number(savedExpiry)) && Number(savedExpiry) > 0) {
    expiryTimestamp = Number(savedExpiry);
    labCreatedLocally = true;
  }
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
    Math.ceil((expiryTimestamp - Date.now()) / 1000)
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
    try {
      await api("/api/health");

      if (hostStatus) {
        hostStatus.textContent = "Connected";
        hostStatus.className = "status-pill connected";
      }
    } catch (_) {
      if (hostStatus) {
        hostStatus.textContent = "Connection failed";
        hostStatus.className = "status-pill";
      }
    }

    const data = await api(labEndpoint("/status"));

    HOSTS.forEach(host => {
      const item = data.containers?.[host] || {};
      const statusElement = document.getElementById("rhcsaStatus");
      const button = document.querySelector(
        `.host-item[data-container="${host}"]`
      );

      const running = item.state === "running";

      button?.classList.toggle("running", running);
      button?.classList.toggle("stopped", !running);

      if (statusElement) {
        statusElement.textContent = running
          ? "Running"
          : ["exited", "dead"].includes(item.state)
            ? "Stopped"
            : item.status || "Not created";
      }
    });

    updateTimerFromStatus(data);

    labReadyForTerminal = Boolean(
      data.running && !data.setting_up && !data.creating
    );

    if (data.creating) {
      writeBusyBanner("creating");
    } else if (data.setting_up) {
      writeBusyBanner("setup");
    } else if (labReadyForTerminal) {
      if (labBusyMessageActive) writeReadyBanner();
      connectAllHosts();
    } else {
      labBusyMessageActive = false;

      if (
        !data.has_containers &&
        !data.running &&
        !data.creating &&
        !data.setting_up
      ) {
        clearAllTerminalDisplays();
      }
    }

    const createButton = document.getElementById("createClusterBtn");
    const stopButton = document.getElementById("stopClusterBtn");
    const destroyButton = document.getElementById("destroyClusterBtn");

    if (createButton && !createButton.dataset.originalText) {
      createButton.disabled = Boolean(data.creating);
    }

    if (stopButton) stopButton.disabled = !data.running;
    if (destroyButton) destroyButton.disabled = !data.has_containers;
  } catch (_) {
    renderTimer();
  } finally {
    statusRefreshInProgress = false;
  }
}

// -------------------------------------------------------------------------
// Document helpers
// -------------------------------------------------------------------------

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    char => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[char]
  );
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
      `<pre><code class="language-${escapeHtml(codeLanguage || "text")}">` +
      `${escapeHtml(codeLines.join("\n"))}</code></pre>`
    );

    codeLines = [];
    codeLanguage = "";
  }

  function flushList() {
    if (listType && listItems.length) {
      output.push(
        `<${listType}>` +
        listItems.map(item => `<li>${inlineMarkdown(item)}</li>`).join("") +
        `</${listType}>`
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
        `<h${level}>${inlineMarkdown(heading[2])}</h${level}>`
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

    if (unordered) {
      flushParagraph();

      if (listType !== "ul") {
        flushList();
        listType = "ul";
      }

      listItems.push(unordered[1]);
      continue;
    }

    const ordered = line.match(/^\s*\d+\.\s+(.+)$/);

    if (ordered) {
      flushParagraph();

      if (listType !== "ol") {
        flushList();
        listType = "ol";
      }

      listItems.push(ordered[1]);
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

// -------------------------------------------------------------------------
// Document category and sequence management
// -------------------------------------------------------------------------

function getDocumentCategory(doc) {
  const name = String(doc.name || doc.path || "").replace(/\\/g, "/");
  const suppliedCategory = String(doc.category || "").trim().toLowerCase();

  const categoryFromField = CATEGORY_ORDER.find(
    category => category.toLowerCase() === suppliedCategory
  );

  if (categoryFromField) return categoryFromField;

  const match = name.match(/(?:^|\/)(Beginner|Intermediate|Advanced)(?:\/|$)/i);

  if (match) {
    return CATEGORY_ORDER.find(
      category => category.toLowerCase() === match[1].toLowerCase()
    ) || null;
  }

  return null;
}

/*
 * Remove repeated entries returned by the documents API.
 * The same document can arrive with different slash styles or casing.
 * Keep one entry for each normalized document name.
 */
function normalizeDocumentKey(doc) {
  const rawName = String(doc?.name || doc?.path || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");

  const fileName = rawName.split("/").pop().toLowerCase();
  const category = String(doc?.category || "")
    .trim()
    .toLowerCase();

  if (!fileName) return "";

  return `${category}::${fileName}`;
}

function deduplicateDocuments(documents) {
  if (!Array.isArray(documents)) return [];

  const uniqueDocuments = new Map();

  documents.forEach(doc => {
    if (!doc || typeof doc !== "object") return;

    const key = normalizeDocumentKey(doc);
    if (!key) return;

    if (!uniqueDocuments.has(key)) {
      uniqueDocuments.set(key, doc);
    }
  });

  return Array.from(uniqueDocuments.values());
}

function getProgressDocuments(data = progressData) {
  return deduplicateDocuments(
    Array.isArray(data?.documents) ? data.documents : []
  );
}

function getProgressDocument(name) {
  return getProgressDocuments().find(doc => doc.name === name) || null;
}

function isDocumentCompleted(name) {
  const doc = getProgressDocument(name);
  return doc?.status === "completed" || doc?.completed === true;
}

function getOrderedDocuments() {
  const progressDocuments = getProgressDocuments();
  const progressOrder = new Map(
    progressDocuments.map((doc, index) => [doc.name, index])
  );

  return [...loadedDocuments].sort((a, b) => {
    const categoryDifference =
      CATEGORY_ORDER.indexOf(a.category) -
      CATEGORY_ORDER.indexOf(b.category);

    if (categoryDifference !== 0) return categoryDifference;

    const aOrder = progressOrder.has(a.name)
      ? progressOrder.get(a.name)
      : Number.MAX_SAFE_INTEGER;

    const bOrder = progressOrder.has(b.name)
      ? progressOrder.get(b.name)
      : Number.MAX_SAFE_INTEGER;

    if (aOrder !== bOrder) {
      return aOrder - bOrder;
    }

    return a.name.localeCompare(b.name);
  });
}

function getCategoryDocuments(category) {
  return getOrderedDocuments().filter(doc => doc.category === category);
}

function getDocumentUnlockState() {
  const states = new Map();

  CATEGORY_ORDER.forEach(category => {
    let previousDocumentsCompleted = true;

    getCategoryDocuments(category).forEach(doc => {
      const completed = isDocumentCompleted(doc.name);
      const unlocked = previousDocumentsCompleted || completed;

      states.set(doc.name, {
        completed,
        unlocked,
        current: unlocked && !completed
      });

      if (!completed) {
        previousDocumentsCompleted = false;
      }
    });
  });

  return states;
}

function getCategoryUnlockState(category) {
  return CATEGORY_ORDER.includes(category);
}

function getCurrentUnlockedDocument(category = selectedCategory) {
  const states = getDocumentUnlockState();

  return getCategoryDocuments(category).find(doc => {
    const state = states.get(doc.name);
    return state?.unlocked && !state.completed;
  }) || null;
}

function getFirstAvailableDocument(category) {
  const documents = getCategoryDocuments(category);
  const states = getDocumentUnlockState();

  return documents.find(doc => {
    const state = states.get(doc.name);
    return state?.unlocked && !state.completed;
  }) || documents.find(doc => states.get(doc.name)?.unlocked) ||
    documents[0] || null;
}

// -------------------------------------------------------------------------
// Document content
// -------------------------------------------------------------------------

function displayDocumentContent(doc) {
  const content = document.getElementById("documentContent");
  if (!content || !doc) return;

  const extension = String(doc.name || "").split(".").pop().toLowerCase();

  if (extension === "html" || extension === "htm") {
    const iframe = document.createElement("iframe");

    iframe.className = "document-html-frame";
    iframe.title = doc.title || doc.name;
    iframe.setAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-presentation allow-forms allow-popups"
    );
    iframe.setAttribute("loading", "eager");
    iframe.srcdoc = String(doc.content || "");

    content.replaceChildren(iframe);
  } else if (extension === "md") {
    content.innerHTML = markdownToHtml(doc.content || "");
  } else {
    const pre = document.createElement("pre");
    pre.className = "document-text-source";
    pre.textContent = doc.content || "";
    content.replaceChildren(pre);
  }
}

function selectDocument(name) {
  const doc = loadedDocuments.find(item => item.name === name);
  if (!doc) return;

  const states = getDocumentUnlockState();
  const state = states.get(name);

  if (!state?.unlocked) return;

  selectedDocument = doc;
  documentSelectionVersion++;

  displayDocumentContent(doc);
  renderDocumentList();
  renderDocumentFeedback(doc);
}

function renderDocumentList() {
  const list = document.getElementById("documentList");
  if (!list) return;

  // Always clear the previous list before rendering.
  list.replaceChildren();

  const documents = getCategoryDocuments(selectedCategory);
  const states = getDocumentUnlockState();

  if (!documents.length) {
    const empty = document.createElement("div");
    empty.className = "document-empty";
    empty.textContent = `No ${selectedCategory} documents found.`;
    list.appendChild(empty);
    return;
  }

  documents.forEach((doc, index) => {
    const state = states.get(doc.name) || {
      completed: false,
      unlocked: false,
      current: false
    };

    const unlocked = state.unlocked;
    const completed = state.completed;

    const item = document.createElement("button");
    item.type = "button";
    item.dataset.documentName = doc.name;

    item.className = [
      "document-list-item",
      completed ? "completed" : "",
      unlocked && !completed ? "current" : "",
      !unlocked ? "locked" : "",
      selectedDocument?.name === doc.name ? "selected" : ""
    ].filter(Boolean).join(" ");

    item.disabled = !unlocked;

    const number = document.createElement("span");
    number.className = "document-number";
    number.textContent = String(index + 1);

    const title = document.createElement("span");
    title.className = "document-item-title";
    title.textContent = doc.title || doc.name.split("/").pop();

    const status = document.createElement("span");
    status.className = "document-item-status";
    status.textContent = completed
      ? "Completed"
      : unlocked
        ? "Available"
        : "Locked";

    item.append(number, title, status);
    item.addEventListener("click", () => selectDocument(doc.name));

    list.appendChild(item);
  });
}

function renderDocumentCategories() {
  const buttons = document.querySelectorAll(".document-category-button");

  const counts = {
    Beginner: "beginnerCount",
    Intermediate: "intermediateCount",
    Advanced: "advancedCount"
  };

  buttons.forEach(button => {
    const category = button.dataset.category;
    const documents = getCategoryDocuments(category);
    const completed = documents.filter(doc => isDocumentCompleted(doc.name)).length;

    button.classList.toggle("active", category === selectedCategory);
    button.disabled = false;

    const count = document.getElementById(counts[category]);

    if (count) {
      count.textContent = `${completed}/${documents.length}`;
    }

    button.title = `${category} documents`;
  });
}

function renderDocuments() {
  renderDocumentCategories();
  renderDocumentList();
}

async function loadDocuments(preferredDocumentName = null) {
  const content = document.getElementById("documentContent");

  try {
    const data = await api("/api/documents");

    if (!Array.isArray(data.documents)) {
      throw new Error("Invalid document response.");
    }

    // Normalize categories and remove duplicate API entries.
    loadedDocuments = deduplicateDocuments(
      data.documents
        .map(doc => ({
          ...doc,
          category: getDocumentCategory(doc)
        }))
        .filter(doc => doc.category !== null)
    );

    if (!loadedDocuments.length) {
      selectedDocument = null;
      content.textContent = "No RHCSA documentation files found.";
      renderDocuments();
      return;
    }

    if (preferredDocumentName) {
      const preferred = loadedDocuments.find(
        doc => doc.name === preferredDocumentName
      );

      if (preferred) {
        selectedCategory = preferred.category;
      }
    }

    const categoryDocuments = getCategoryDocuments(selectedCategory);
    const states = getDocumentUnlockState();

    const preferredDoc = categoryDocuments.find(
      doc => doc.name === preferredDocumentName
    );

    const currentDoc = categoryDocuments.find(doc => {
      const state = states.get(doc.name);
      return state?.unlocked && !state.completed;
    });

    const selectedInCategory = categoryDocuments.find(
      doc => doc.name === selectedDocument?.name
    );

    const target =
      (preferredDoc && states.get(preferredDoc.name)?.unlocked
        ? preferredDoc
        : null) ||
      currentDoc ||
      (selectedInCategory && states.get(selectedInCategory.name)?.unlocked
        ? selectedInCategory
        : null) ||
      categoryDocuments[0] ||
      null;

    if (target) {
      selectedDocument = target;
      documentSelectionVersion++;

      displayDocumentContent(target);
      renderDocumentFeedback(target);
    } else {
      selectedDocument = null;
      content.textContent = `No documents found in ${selectedCategory}.`;
    }

    renderDocuments();
  } catch (error) {
    content.textContent = `Unable to load documents: ${error.message}`;
  }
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

  const selectionVersion = documentSelectionVersion;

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

  const starsContainer = panel.querySelector(".document-feedback-stars");
  const commentInput = panel.querySelector(".document-feedback-text");
  const submitButton = panel.querySelector(".document-feedback-submit");
  const message = panel.querySelector(".document-feedback-message");

  let selectedRating = 0;

  function paintStars() {
    starsContainer.querySelectorAll("button").forEach(star => {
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
      name: doc.name
    });

    const existing = await api(
      `/api/documents/feedback?${query.toString()}`
    );

    if (
      !panel.isConnected ||
      selectedDocument?.name !== doc.name ||
      selectionVersion !== documentSelectionVersion
    ) {
      return;
    }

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
          feedback: commentInput.value.trim()
        })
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
// Category selection
// -------------------------------------------------------------------------

function selectCategory(category) {
  if (!CATEGORY_ORDER.includes(category)) return;

  selectedCategory = category;

  const firstDocument = getFirstAvailableDocument(category);

  if (firstDocument) {
    selectedDocument = firstDocument;
    documentSelectionVersion++;

    displayDocumentContent(firstDocument);
    renderDocumentFeedback(firstDocument);
  } else {
    selectedDocument = null;
    documentSelectionVersion++;

    const content = document.getElementById("documentContent");

    if (content) {
      content.textContent = `No documents found in ${category}.`;
    }
  }

  renderDocuments();
}

document.querySelectorAll(".document-category-button").forEach(button => {
  button.addEventListener("click", () => {
    selectCategory(button.dataset.category);
  });
});

// -------------------------------------------------------------------------
// Progress tracking
// -------------------------------------------------------------------------

function setProgressMessage(text, kind) {
  const message = document.getElementById("progressMessage");
  if (!message) return;

  message.textContent = text || "";
  message.className = `progress-message${kind ? ` ${kind}` : ""}`;
}

function getCurrentProgressDocument(data) {
  const documents = getProgressDocuments(data);

  const currentName =
    data?.current ||
    data?.current_document ||
    data?.currentDocument ||
    data?.current_doc;

  if (currentName && typeof currentName === "object") {
    return documents.find(doc => doc.name === currentName.name) || currentName;
  }

  return (
    documents.find(doc => doc.name === currentName) ||
    documents.find(doc => doc.status === "current") ||
    documents.find(doc => doc.status === "in_progress") ||
    documents.find(doc => doc.status !== "completed") ||
    null
  );
}

function renderProgress(data) {
  if (!data || typeof data !== "object") return;

  progressData = data;

  const bar = document.getElementById("progressBar");
  const percent = document.getElementById("progressPercent");
  const count = document.getElementById("progressCount");
  const checkButton = document.getElementById("progressCheckBtn");

  const documents = getProgressDocuments(data);
  const completed = documents.filter(
    doc => doc.status === "completed" || doc.completed === true
  ).length;

  const total = Number(data.total ?? documents.length);
  const percentage = Number(
    data.percent ?? (total ? completed / total * 100 : 0)
  );

  const allCompleted = total > 0 && completed >= total;

  if (bar) bar.style.width = `${percentage}%`;
  if (percent) percent.textContent = `${Math.round(percentage)}%`;

  if (count) {
    count.textContent = `${completed} / ${total} completed`;
  }

  const currentDoc = getCurrentProgressDocument(data);

  if (checkButton) {
    checkButton.disabled = progressBusy || allCompleted || !currentDoc;

    checkButton.textContent = allCompleted
      ? "All documents completed"
      : currentDoc?.has_check
        ? "Run check"
        : "Mark complete";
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
  if (progressBusy) return;

  const button = document.getElementById("progressCheckBtn");

  progressBusy = true;
  setProgressMessage("", "");

  if (button) {
    button.disabled = true;
    button.textContent = "Checking...";
  }

  try {
    const latestProgress = await api(labEndpoint("/progress"));
    progressData = latestProgress;

    const name = selectedDocument?.name;

    if (!name) {
      throw new Error("Select a document before marking it complete.");
    }

    const currentDoc = getProgressDocuments(latestProgress).find(
      doc => doc.name === name
    );

    if (!currentDoc) {
      throw new Error("The selected document was not found in progress data.");
    }

    if (currentDoc.status === "completed" || currentDoc.completed === true) {
      throw new Error("This document is already completed.");
    }

    const result = await api(labEndpoint("/progress/complete"), {
      method: "POST",
      body: JSON.stringify({ name })
    });

    let updatedProgress = result;

    if (!Array.isArray(updatedProgress.documents)) {
      updatedProgress = await api(labEndpoint("/progress"));
    }

    progressData = updatedProgress;

    const completedDocument = loadedDocuments.find(
      doc => doc.name === name
    );

    const currentCategory = completedDocument?.category || selectedCategory;
    selectedCategory = currentCategory;

    const nextDocument = getCurrentUnlockedDocument(currentCategory);

    if (nextDocument) {
      selectedDocument = nextDocument;
      documentSelectionVersion++;

      displayDocumentContent(nextDocument);
      renderDocumentFeedback(nextDocument);
    } else {
      const categoryDocuments = getCategoryDocuments(currentCategory);
      const categoryCompleted = categoryDocuments.every(
        doc => isDocumentCompleted(doc.name)
      );

      if (categoryCompleted) {
        const nextCategory = CATEGORY_ORDER[
          CATEGORY_ORDER.indexOf(currentCategory) + 1
        ];

        if (nextCategory && getCategoryDocuments(nextCategory).length) {
          selectedCategory = nextCategory;

          const firstNextCategoryDocument =
            getFirstAvailableDocument(nextCategory);

          if (firstNextCategoryDocument) {
            selectedDocument = firstNextCategoryDocument;
            documentSelectionVersion++;

            displayDocumentContent(firstNextCategoryDocument);
            renderDocumentFeedback(firstNextCategoryDocument);
          }
        } else {
          selectedDocument = completedDocument || null;
        }
      }
    }

    renderProgress(updatedProgress);

    setProgressMessage(
      updatedProgress.complete || updatedProgress.completed_all
        ? "All documents completed."
        : "Document completed. Next document opened.",
      "success"
    );
  } catch (error) {
    setProgressMessage(error.message, "error");

    try {
      const latestProgress = await api(labEndpoint("/progress"));
      renderProgress(latestProgress);
    } catch (_) {}
  } finally {
    progressBusy = false;

    if (progressData) {
      renderProgress(progressData);
    } else if (button) {
      button.disabled = false;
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
  setProgressMessage("", "");

  if (button) {
    button.disabled = true;
    button.textContent = "Resetting...";
  }

  try {
    const data = await api(labEndpoint("/progress/reset"), {
      method: "POST"
    });

    let updatedProgress = data;

    if (!Array.isArray(updatedProgress.documents)) {
      updatedProgress = await api(labEndpoint("/progress"));
    }

    selectedCategory = "Beginner";
    selectedDocument = null;
    documentSelectionVersion++;

    renderProgress(updatedProgress);
    await loadDocuments();

    setProgressMessage("Progress reset.", "success");
  } catch (error) {
    setProgressMessage(error.message, "error");
  } finally {
    progressBusy = false;

    if (button) {
      button.disabled = false;
      button.textContent = "Reset";
    }

    if (progressData) {
      renderProgress(progressData);
    }
  }
}

// -------------------------------------------------------------------------
// Lab actions
// -------------------------------------------------------------------------

async function clusterAction(action) {
  const buttonId = action === "create"
    ? "createClusterBtn"
    : action === "stop"
      ? "stopClusterBtn"
      : "destroyClusterBtn";

  const button = document.getElementById(buttonId);

  if (
    action === "destroy" &&
    !confirm("Destroy the RHCSA lab and its resources?")
  ) {
    return;
  }

  setLoading(
    button,
    true,
    action === "create" ? "Creating..." : "Working..."
  );

  try {
    const payload = action === "create"
      ? { sid: socket.id }
      : undefined;

    await api(labEndpoint(`/${action}`), {
      method: "POST",
      ...(payload ? { body: JSON.stringify(payload) } : {})
    });

    if (action === "create") {
      playSound(startSound);

      HOSTS.forEach(clearTerminalDisplay);

      startCountdown(DEFAULT_LAB_DURATION_SECONDS);
      labReadyForTerminal = false;

      writeBusyBanner("creating");
    }

    if (action === "stop" || action === "destroy") {
      playSound(stopSound);

      clearCountdown();

      labReadyForTerminal = false;
      labBusyMessageActive = false;

      HOSTS.forEach(host => {
        delete busyBannerShown[host];
        closeTerminalSession(host);
      });
    }

    if (action === "destroy") {
      clearAllTerminalDisplays();
    }

    await refreshStatus();
  } catch (error) {
    alert(error.message);

    if (action === "create") clearCountdown();
  } finally {
    setLoading(button, false);
    await refreshStatus();
  }
}

// -------------------------------------------------------------------------
// Workspace controls
// -------------------------------------------------------------------------

(function initializeWorkspaceControls() {
  const workspace = document.getElementById("workspace");
  const horizontalSplitter = document.getElementById("horizontalSplitter");
  const verticalSplitter = document.getElementById("verticalSplitter");

  const terminalMaximizeBtn =
    document.getElementById("terminalMaximizeBtn");

  const documentMaximizeBtn =
    document.getElementById("documentMaximizeBtn");

  const terminalPanel = document.getElementById("terminalPanel");
  const documentsPanel = document.getElementById("documentsPanel");

  if (!workspace) return;

  let maximizedPanel = null;

  function fitTerminal() {
    requestAnimationFrame(resizeActiveTerminal);
  }

  function setMaximized(panel) {
    const isAlreadyMaximized = maximizedPanel === panel;

    workspace.classList.remove(
      "terminal-maximized",
      "documents-maximized"
    );

    maximizedPanel = isAlreadyMaximized ? null : panel;

    if (maximizedPanel) {
      workspace.classList.add(
        maximizedPanel === "terminal"
          ? "terminal-maximized"
          : "documents-maximized"
      );
    }

    if (terminalMaximizeBtn) {
      terminalMaximizeBtn.title =
        maximizedPanel === "terminal"
          ? "Restore terminal layout"
          : "Maximize terminal";

      terminalMaximizeBtn.setAttribute(
        "aria-label",
        terminalMaximizeBtn.title
      );
    }

    if (documentMaximizeBtn) {
      documentMaximizeBtn.title =
        maximizedPanel === "documents"
          ? "Restore document layout"
          : "Maximize documents";

      documentMaximizeBtn.setAttribute(
        "aria-label",
        documentMaximizeBtn.title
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

    horizontalSplitter.addEventListener("pointerdown", event => {
      if (maximizedPanel) return;

      dragging = true;
      startX = event.clientX;
      startWidth = terminalPanel.getBoundingClientRect().width;

      horizontalSplitter.setPointerCapture(event.pointerId);
      document.body.classList.add("resizing-horizontal");
      event.preventDefault();
    });

    horizontalSplitter.addEventListener("pointermove", event => {
      if (!dragging || maximizedPanel) return;

      const bounds = workspace.getBoundingClientRect();

      const availableWidth =
        bounds.width -
        horizontalSplitter.getBoundingClientRect().width -
        32;

      const minWidth = 220;
      const maxWidth = availableWidth - minWidth;

      const leftWidth = Math.max(
        minWidth,
        Math.min(maxWidth, startWidth + event.clientX - startX)
      );

      workspace.style.setProperty("--terminal-width", `${leftWidth}px`);
      workspace.style.setProperty(
        "--documents-width",
        `${availableWidth - leftWidth}px`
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
    horizontalSplitter.addEventListener(
      "lostpointercapture",
      stopHorizontalDragging
    );

    horizontalSplitter.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;

      event.preventDefault();

      const bounds = workspace.getBoundingClientRect();

      const availableWidth =
        bounds.width -
        horizontalSplitter.getBoundingClientRect().width -
        32;

      const minWidth = 220;
      const maxWidth = availableWidth - minWidth;
      const current = terminalPanel.getBoundingClientRect().width;

      const next = Math.max(
        minWidth,
        Math.min(
          maxWidth,
          current + (event.key === "ArrowRight" ? 20 : -20)
        )
      );

      workspace.style.setProperty("--terminal-width", `${next}px`);
      workspace.style.setProperty(
        "--documents-width",
        `${availableWidth - next}px`
      );

      fitTerminal();
    });
  }

  if (verticalSplitter) {
    let dragging = false;
    let startY = 0;
    let startHeight = 0;

    verticalSplitter.addEventListener("pointerdown", event => {
      if (maximizedPanel) return;

      dragging = true;
      startY = event.clientY;
      startHeight = workspace.getBoundingClientRect().height;

      verticalSplitter.setPointerCapture(event.pointerId);
      document.body.classList.add("resizing-vertical");
      event.preventDefault();
    });

    verticalSplitter.addEventListener("pointermove", event => {
      if (!dragging || maximizedPanel) return;

      const newHeight = Math.max(
        300,
        startHeight + event.clientY - startY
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
    verticalSplitter.addEventListener(
      "lostpointercapture",
      stopVerticalDragging
    );

    verticalSplitter.addEventListener("keydown", event => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;

      event.preventDefault();

      const currentHeight = workspace.getBoundingClientRect().height;
      const adjustment = event.key === "ArrowDown" ? 20 : -20;

      workspace.style.height =
        `${Math.max(300, currentHeight + adjustment)}px`;

      fitTerminal();
    });
  }

  window.addEventListener("resize", fitTerminal);
})();

// -------------------------------------------------------------------------
// Document pane toggle
// -------------------------------------------------------------------------

(function initializeDocumentListToggle() {
  const documentsPanel = document.getElementById("documentsPanel");
  const toggleButton = document.getElementById("toggleDocumentListBtn");

  if (!documentsPanel || !toggleButton) return;

  function updateToggleState() {
    const isHidden = documentsPanel.classList.contains("hide-document-list");

    toggleButton.textContent = isHidden ? "▶" : "◀";
    toggleButton.title = isHidden
      ? "Show document list"
      : "Hide document list";

    toggleButton.setAttribute("aria-label", toggleButton.title);
    toggleButton.setAttribute("aria-expanded", String(!isHidden));
  }

  /*
   * Handle the click during document capture.
   * This prevents any additional click handlers on the button, including
   * an inline HTML handler, from toggling the class a second time.
   */
  document.addEventListener("click", event => {
    const clickedButton = event.target.closest("#toggleDocumentListBtn");

    if (!clickedButton || clickedButton !== toggleButton) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    documentsPanel.classList.toggle("hide-document-list");
    updateToggleState();

    requestAnimationFrame(resizeActiveTerminal);
  }, true);

  updateToggleState();
})();

// -------------------------------------------------------------------------
// Event listeners
// -------------------------------------------------------------------------

document.querySelectorAll(".host-item").forEach(button => {
  button.addEventListener("click", () => {
    setActiveHost(button.dataset.container);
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

document.getElementById("documentsButton")?.addEventListener("click", () => {
  const documentsPanel = document.getElementById("documentsPanel");
  if (!documentsPanel) return;

  documentsPanel.scrollIntoView({
    behavior: "smooth",
    block: "start"
  });

  documentsPanel.classList.add("documents-highlight");

  window.setTimeout(() => {
    documentsPanel.classList.remove("documents-highlight");
  }, 1200);
});

document.getElementById("startBtn")?.addEventListener("click", async () => {
  try {
    await api(
      labEndpoint(`/containers/${encodeURIComponent(activeContainer)}/start`),
      { method: "POST" }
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
      { method: "POST" }
    );

    playSound(stopSound);

    await closeTerminalSession(activeContainer);
    clearTerminalDisplay(activeContainer);
    await refreshStatus();
  } catch (error) {
    alert(error.message);
  }
});

document.getElementById("deleteBtn")?.addEventListener("click", async () => {
  if (!confirm("Destroy the RHCSA server?")) return;

  try {
    await api(
      labEndpoint(`/containers/${encodeURIComponent(activeContainer)}`),
      { method: "DELETE" }
    );

    playSound(stopSound);

    await closeTerminalSession(activeContainer);
    clearTerminalDisplay(activeContainer);
    await refreshStatus();
  } catch (error) {
    alert(error.message);
  }
});

// -------------------------------------------------------------------------
// Socket events
// -------------------------------------------------------------------------

socket.on("cluster_complete", async data => {
  if (data.lab && data.lab !== CURRENT_LAB) return;

  if (data.success) {
    await refreshStatus();
    await connectTerminal(activeContainer);
  } else {
    clearCountdown();
    clearAllTerminalDisplays();
    await refreshStatus();
  }

  alert(data.message || (
    data.success ? "Lab created." : "Creation failed."
  ));
});

socket.on("lab_ready", async data => {
  if (data.lab && data.lab !== CURRENT_LAB) return;

  await refreshStatus();

  if (data.success === false) {
    alert(data.message || "Lab setup failed.");
  }
});

socket.on("cluster_expired", async data => {
  if (data.lab && data.lab !== CURRENT_LAB) return;

  playSound(stopSound);

  clearCountdown();
  clearAllTerminalDisplays();

  await refreshStatus();

  alert(data.message || "The lab has expired.");
});

socket.on("connect", refreshStatus);

// -------------------------------------------------------------------------
// Initialization
// -------------------------------------------------------------------------

restoreTimerExpiry();

createLocalTerminal(activeContainer);
showActiveTerminal();

refreshStatus();

loadDocuments().then(() => {
  selectCategory(selectedCategory);
});

loadProgress();

setInterval(renderTimer, 1000);
setInterval(refreshStatus, 10000);
setInterval(loadProgress, 5000);
