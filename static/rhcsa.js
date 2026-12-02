
"use strict";

const socket = io({ transports: ["polling"] });

const CURRENT_LAB = "rhcsa";
const HOST = "rhcsa-server";

const DEFAULT_LAB_DURATION_SECONDS = 3600;
const TERMINAL_POLL_INTERVAL_MS = 50;
const INPUT_FLUSH_DELAY_MS = 5;
const MAX_STORED_TERMINAL_OUTPUT = 300000;

const CATEGORY_ORDER = ["beginner", "intermediate", "advanced"];

const STORAGE_PREFIX = `vm-lab-${CURRENT_LAB}`;
const TIMER_STORAGE_KEY = `${STORAGE_PREFIX}-expiry`;
const TERMINAL_SESSION_STORAGE_KEY = `${STORAGE_PREFIX}-terminal-session`;
const TERMINAL_OUTPUT_STORAGE_KEY = `${STORAGE_PREFIX}-terminal-output`;

const terminalElement = document.getElementById("terminal");
const terminalState = document.getElementById("terminalState");
const hostStatus = document.getElementById("hostStatus");

const labEndpoint = (path) => `/api/${CURRENT_LAB}${path}`;

let terminal = null;
let fitAddon = null;
let terminalSessionId = null;
let terminalPollTimer = null;
let terminalPolling = false;
let terminalConnecting = false;
let terminalInputQueue = "";
let terminalInputTimer = null;

let documents = [];
let progressData = null;
let selectedDocument = null;
let selectedCategory = "beginner";
let progressBusy = false;

let expiryTimestamp = null;
let statusRefreshInProgress = false;
let labReadyForTerminal = false;
let labBusyMessageActive = false;
let busyBannerShown = false;
let maximizedPanel = null;

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    credentials: "same-origin",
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

function setProgressMessage(message, type = "") {
  const element = document.getElementById("progressMessage");
  if (!element) return;

  element.textContent = message;
  element.className = `progress-message ${type}`.trim();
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

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function normalizeCategory(category) {
  const value = String(category || "general").trim().toLowerCase();

  if (value.includes("beginner")) return "beginner";
  if (value.includes("intermediate")) return "intermediate";
  if (value.includes("advanced")) return "advanced";

  return value;
}

// -------------------------------------------------------------------------
// Timer
// -------------------------------------------------------------------------

function saveTimerExpiry(timestamp) {
  if (timestamp === null) {
    removeStorage(TIMER_STORAGE_KEY);
  } else {
    writeStorage(TIMER_STORAGE_KEY, timestamp);
  }
}

function startCountdown(seconds) {
  expiryTimestamp = Date.now() + Math.ceil(seconds) * 1000;
  saveTimerExpiry(expiryTimestamp);
  renderTimer();
}

function clearCountdown() {
  expiryTimestamp = null;
  saveTimerExpiry(null);
  renderTimer();
}

function renderTimer() {
  const timer = document.getElementById("clusterTimer");
  if (!timer) return;

  if (expiryTimestamp === null) {
    timer.textContent = "--:--:--";
    return;
  }

  const remaining = Math.max(
    0,
    Math.ceil((expiryTimestamp - Date.now()) / 1000)
  );

  const hours = String(Math.floor(remaining / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((remaining % 3600) / 60)).padStart(2, "0");
  const seconds = String(remaining % 60).padStart(2, "0");

  timer.textContent = `${hours}:${minutes}:${seconds}`;

  if (remaining === 0) {
    expiryTimestamp = null;
    saveTimerExpiry(null);
    refreshStatus();
  }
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
    saveTimerExpiry(expiryTimestamp);
    renderTimer();
    return;
  }

  if (!data.has_containers && !data.creating) {
    clearCountdown();
  } else {
    renderTimer();
  }
}

// -------------------------------------------------------------------------
// Terminal
// -------------------------------------------------------------------------

function getSavedTerminalSession() {
  return readStorage(TERMINAL_SESSION_STORAGE_KEY, null);
}

function saveTerminalSession(sessionId) {
  writeStorage(TERMINAL_SESSION_STORAGE_KEY, sessionId);
}

function removeSavedTerminalSession() {
  removeStorage(TERMINAL_SESSION_STORAGE_KEY);
}

function saveTerminalOutput(output) {
  let previous = readStorage(TERMINAL_OUTPUT_STORAGE_KEY, "") || "";
  previous += output;

  if (previous.length > MAX_STORED_TERMINAL_OUTPUT) {
    previous = previous.slice(-MAX_STORED_TERMINAL_OUTPUT);
  }

  writeStorage(TERMINAL_OUTPUT_STORAGE_KEY, previous);
}

function restoreTerminalOutput() {
  const output = readStorage(TERMINAL_OUTPUT_STORAGE_KEY, "");

  if (output && terminal) {
    terminal.write(output);
  }
}

function clearTerminalOutput() {
  removeStorage(TERMINAL_OUTPUT_STORAGE_KEY);
}

function writeTerminal(output, persist = true) {
  if (!output || !terminal) return;

  terminal.write(output);

  if (persist) {
    saveTerminalOutput(output);
  }
}

function initializeTerminal() {
  if (terminal || !terminalElement || typeof Terminal === "undefined") {
    return;
  }

  terminal = new Terminal({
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

  if (typeof FitAddonClass === "function") {
    fitAddon = new FitAddonClass();
    terminal.loadAddon(fitAddon);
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
      navigator.clipboard?.readText().then(text => {
        if (text) terminal.paste(text);
      }).catch(() => {});

      return false;
    }

    return true;
  });

  terminal.onData(data => {
    if (!terminalSessionId || !labReadyForTerminal) return;

    terminalInputQueue += data;

    if (!terminalInputTimer) {
      terminalInputTimer = setTimeout(() => {
        terminalInputTimer = null;
        flushTerminalInput();
      }, INPUT_FLUSH_DELAY_MS);
    }
  });

  terminal.onResize(size => {
    if (!terminalSessionId) return;

    fetch(`/api/terminal/${terminalSessionId}/resize`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cols: size.cols,
        rows: size.rows
      })
    }).catch(() => {});
  });

  terminal.write("\x1b[?25l");
}

async function flushTerminalInput() {
  if (!terminalSessionId || !terminalInputQueue) return;

  const sessionId = terminalSessionId;
  const data = terminalInputQueue;

  terminalInputQueue = "";

  try {
    await api(`/api/terminal/${sessionId}/write`, {
      method: "POST",
      body: JSON.stringify({ data })
    });
  } catch (_) {
    if (terminalSessionId === sessionId) {
      terminalInputQueue = data + terminalInputQueue;
    }
  }

  if (terminalInputQueue && terminalSessionId === sessionId) {
    terminalInputTimer = setTimeout(() => {
      terminalInputTimer = null;
      flushTerminalInput();
    }, INPUT_FLUSH_DELAY_MS);
  }
}

function resizeTerminal() {
  if (!terminal || !fitAddon) return;

  try {
    fitAddon.fit();
    terminal.refresh(0, terminal.rows - 1);
  } catch (_) {}
}

function setTerminalState(text, className = "terminal-state") {
  if (!terminalState) return;

  terminalState.textContent = text;
  terminalState.className = className;
}

function showBusyBanner(type) {
  if (busyBannerShown === type) return;

  busyBannerShown = type;
  labBusyMessageActive = true;

  initializeTerminal();

  if (type === "creating") {
    writeTerminal(
      "\r\n\x1b[33m[RHCSA] Creating Rocky Linux practice container...\x1b[0m\r\n" +
      "\x1b[33m[RHCSA] The terminal will connect automatically when the lab is ready.\x1b[0m\r\n"
    );
  } else {
    writeTerminal(
      "\r\n\x1b[33m[RHCSA] Installing RHCSA practice packages in the background...\x1b[0m\r\n" +
      "\x1b[33m[RHCSA] Please wait for setup to finish.\x1b[0m\r\n"
    );
  }

  setTerminalState("Setting up...");
}

function showReadyBanner() {
  if (labBusyMessageActive) {
    writeTerminal(
      "\r\n\x1b[32m[RHCSA] Setup complete. Connecting to RHCSA server...\x1b[0m\r\n"
    );
  }

  labBusyMessageActive = false;
  busyBannerShown = false;
}

async function connectTerminal() {
  initializeTerminal();

  if (
    !terminal ||
    terminalSessionId ||
    terminalConnecting ||
    !labReadyForTerminal
  ) {
    return;
  }

  terminalConnecting = true;

  try {
    const savedSessionId = getSavedTerminalSession();

    if (savedSessionId) {
      try {
        const response = await fetch(
          `/api/terminal/${savedSessionId}/read`,
          {
            credentials: "same-origin",
            cache: "no-store"
          }
        );

        if (response.ok) {
          const data = await response.json();

          if (!data.closed) {
            terminalSessionId = savedSessionId;

            if (data.output) {
              writeTerminal(data.output);
            }

            terminal.write("\x1b[?25h");
            setTerminalState("Connected", "terminal-state online");

            pollTerminal();
            resizeTerminal();
            terminal.focus();
            return;
          }
        }
      } catch (_) {}

      removeSavedTerminalSession();
    }

    const data = await api(labEndpoint("/terminal/open"), {
      method: "POST",
      body: JSON.stringify({
        container: HOST
      })
    });

    terminalSessionId = data.session_id;
    saveTerminalSession(data.session_id);

    terminal.write("\x1b[?25h");
    setTerminalState("Connected", "terminal-state online");

    resizeTerminal();
    terminal.focus();
    pollTerminal();

  } catch (error) {
    setTerminalState("Connection failed", "terminal-state error");
    writeTerminal(`\r\n\x1b[31m${error.message}\x1b[0m\r\n`);
  } finally {
    terminalConnecting = false;
  }
}

async function pollTerminal() {
  const sessionId = terminalSessionId;

  if (!sessionId || terminalPolling) return;

  terminalPolling = true;

  try {
    const response = await fetch(
      `/api/terminal/${sessionId}/read`,
      {
        credentials: "same-origin",
        cache: "no-store"
      }
    );

    const data = await response.json();

    if (data.output) {
      writeTerminal(data.output);
    }

    if (data.closed || !response.ok) {
      closeTerminal(false);
      setTerminalState("Session closed");
      return;
    }
  } catch (_) {
  } finally {
    terminalPolling = false;
  }

  if (terminalSessionId === sessionId) {
    terminalPollTimer = setTimeout(
      pollTerminal,
      TERMINAL_POLL_INTERVAL_MS
    );
  }
}

async function closeTerminal(sendRequest = true) {
  const sessionId = terminalSessionId;

  terminalSessionId = null;
  terminalConnecting = false;
  terminalPolling = false;
  terminalInputQueue = "";

  clearTimeout(terminalPollTimer);
  clearTimeout(terminalInputTimer);

  terminalPollTimer = null;
  terminalInputTimer = null;

  if (sessionId && sendRequest) {
    try {
      await fetch(`/api/terminal/${sessionId}`, {
        method: "DELETE",
        credentials: "same-origin"
      });
    } catch (_) {}
  }

  removeSavedTerminalSession();

  if (terminal) {
    terminal.write("\x1b[?25l");
    terminal.blur();
  }

  setTerminalState("Not connected");
}

function clearTerminal() {
  closeTerminal();
  clearTerminalOutput();

  if (terminal) {
    terminal.reset();
    terminal.write("\x1b[?25l");
  }
}

// -------------------------------------------------------------------------
// Lab status
// -------------------------------------------------------------------------

function updateHostStatus(text, connected) {
  const statusElement = document.getElementById("rhcsaStatus");

  if (statusElement) {
    statusElement.textContent = text;
  }

  if (hostStatus) {
    hostStatus.textContent = connected ? "Connected" : "Disconnected";
    hostStatus.className = connected
      ? "status-pill connected"
      : "status-pill";
  }
}

function updateLabButtons(data) {
  const createButton = document.getElementById("createClusterBtn");
  const stopButton = document.getElementById("stopClusterBtn");
  const destroyButton = document.getElementById("destroyClusterBtn");

  const creating = Boolean(data.creating);
  const settingUp = Boolean(data.setting_up);
  const running = Boolean(data.containers?.[HOST]?.running);
  const hasContainers = Boolean(data.has_containers);

  if (createButton && !createButton.dataset.originalText) {
    createButton.disabled = creating || settingUp || running;
  }

  if (stopButton && !stopButton.dataset.originalText) {
    stopButton.disabled = creating || settingUp || !running;
  }

  if (destroyButton && !destroyButton.dataset.originalText) {
    destroyButton.disabled = creating || settingUp || !hasContainers;
  }
}

async function refreshStatus() {
  if (statusRefreshInProgress) return;

  statusRefreshInProgress = true;

  try {
    const data = await api(labEndpoint("/status"));

    const container = data.containers?.[HOST] || {};
    const running = Boolean(container.running);

    if (data.creating) {
      updateHostStatus("Creating...", false);
    } else if (data.setting_up) {
      updateHostStatus("Installing packages...", true);
    } else if (running) {
      updateHostStatus("Running", true);
    } else if (data.has_containers) {
      updateHostStatus("Stopped", false);
    } else {
      updateHostStatus("Not created", false);
    }

    updateLabButtons(data);
    updateTimerFromStatus(data);

    labReadyForTerminal = Boolean(
      running && !data.creating && !data.setting_up
    );

    if (data.creating) {
      showBusyBanner("creating");
      setTerminalState("Creating...");
    } else if (data.setting_up) {
      showBusyBanner("setup");
      setTerminalState("Setting up...");
    } else if (labReadyForTerminal) {
      if (labBusyMessageActive) {
        showReadyBanner();
      }

      await connectTerminal();
    } else if (!data.has_containers && !data.creating) {
      clearTerminal();
      labReadyForTerminal = false;
    }

    return data;

  } catch (error) {
    updateHostStatus("Unavailable", false);
    console.error("RHCSA status:", error);
    return null;
  } finally {
    statusRefreshInProgress = false;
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
    !confirm("Destroy the RHCSA practice container and its network?")
  ) {
    return;
  }

  setLoading(
    button,
    true,
    action === "create" ? "Creating..." :
      action === "stop" ? "Stopping..." : "Destroying..."
  );

  try {
    const options = {
      method: "POST"
    };

    if (action === "create") {
      options.body = JSON.stringify({
        sid: socket.id
      });
    }

    const data = await api(labEndpoint(`/${action}`), options);

    setProgressMessage(
      data.message || `RHCSA lab ${action} request completed.`,
      "success"
    );

    if (action === "create") {
      startCountdown(DEFAULT_LAB_DURATION_SECONDS);
      labReadyForTerminal = false;
      showBusyBanner("creating");
    }

    if (action === "stop" || action === "destroy") {
      labReadyForTerminal = false;
      labBusyMessageActive = false;
      await closeTerminal();
    }

    if (action === "destroy") {
      clearCountdown();
      clearTerminalOutput();

      if (terminal) {
        terminal.reset();
      }

      busyBannerShown = false;
      await loadProgress();
    }

    await refreshStatus();

  } catch (error) {
    setProgressMessage(error.message, "error");
    await refreshStatus();
  } finally {
    setLoading(button, false);
    await refreshStatus();
  }
}

// -------------------------------------------------------------------------
// Documents
// -------------------------------------------------------------------------

function markdownToHtml(markdown) {
  const lines = String(markdown || "")
    .replace(/\r\n/g, "\n")
    .split("\n");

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

    output.push(
      `<p>${inlineMarkdown(paragraph.join(" ").trim())}</p>`
    );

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

      output.push(
        `<blockquote><p>${inlineMarkdown(quote[1])}</p></blockquote>`
      );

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

    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);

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

  return output.join("\n");
}

function renderDocumentContent(content, name) {
  const extension = String(name || "").split(".").pop().toLowerCase();

  if (extension === "html" || extension === "htm") {
    return content || "";
  }

  if (extension === "md") {
    return markdownToHtml(content);
  }

  return `<pre class="document-text">${escapeHtml(content || "")}</pre>`;
}

function getProgressDocument(name) {
  return progressData?.documents?.find(document => document.name === name);
}

function getDocumentStatus(name) {
  return getProgressDocument(name)?.status || "locked";
}

function getCategoryDocuments() {
  return documents.filter(
    document => normalizeCategory(document.category) === selectedCategory
  );
}

function renderCategoryCounts() {
  CATEGORY_ORDER.forEach(category => {
    const element = document.getElementById(`${category}Count`);
    if (!element) return;

    const categoryDocuments = documents.filter(
      item => normalizeCategory(item.category) === category
    );

    const completed = categoryDocuments.filter(
      item => getDocumentStatus(item.name) === "completed"
    ).length;

    element.textContent = `${completed}/${categoryDocuments.length}`;
  });
}

function updateCategoryButtons() {
  document.querySelectorAll(".document-category-button").forEach(button => {
    const category = normalizeCategory(button.dataset.category);

    button.classList.toggle("active", category === selectedCategory);
  });
}

function renderProgress(data) {
  progressData = data;

  const total = Number(data.total || 0);
  const completed = Number(data.completed || 0);
  const percent = Number(data.percent || 0);

  const percentElement = document.getElementById("progressPercent");
  const countElement = document.getElementById("progressCount");
  const barElement = document.getElementById("progressBar");

  if (percentElement) {
    percentElement.textContent = `${percent}%`;
  }

  if (countElement) {
    countElement.textContent = `${completed} / ${total} completed`;
  }

  if (barElement) {
    barElement.style.width = `${percent}%`;
  }

  renderCategoryCounts();
  renderDocumentList();
}

async function loadDocuments() {
  const data = await api(labEndpoint("/documents"));

  documents = Array.isArray(data.documents)
    ? data.documents
    : [];

  renderCategoryCounts();
  renderDocumentList();

  if (selectedDocument) {
    const updated = documents.find(
      item => item.name === selectedDocument.name
    );

    if (updated && getDocumentStatus(updated.name) !== "locked") {
      renderDocument(updated);
      return;
    }
  }

  const currentName = progressData?.current;

  const currentDocument = documents.find(
    item => item.name === currentName
  );

  if (currentDocument) {
    selectedCategory = normalizeCategory(currentDocument.category);
    updateCategoryButtons();
    renderDocumentList();
    renderDocument(currentDocument);
    return;
  }

  const firstAvailable = documents.find(
    item => getDocumentStatus(item.name) !== "locked"
  );

  if (firstAvailable) {
    selectedCategory = normalizeCategory(firstAvailable.category);
    updateCategoryButtons();
    renderDocumentList();
    renderDocument(firstAvailable);
  } else {
    selectedDocument = null;

    const content = document.getElementById("documentContent");

    if (content) {
      content.textContent = "No RHCSA documents are available.";
    }
  }
}

async function loadProgress() {
  const data = await api(labEndpoint("/progress"));
  renderProgress(data);
}

async function refreshDocuments() {
  try {
    await loadProgress();
    await loadDocuments();
    setProgressMessage("Documents refreshed.", "success");
  } catch (error) {
    setProgressMessage(error.message, "error");
  }
}

function renderDocumentList() {
  const list = document.getElementById("documentList");
  if (!list) return;

  list.replaceChildren();

  const categoryDocuments = getCategoryDocuments();

  if (!categoryDocuments.length) {
    const empty = document.createElement("div");
    empty.className = "document-empty";
    empty.textContent = "No documents available in this category.";
    list.appendChild(empty);
    return;
  }

  categoryDocuments.forEach(item => {
    const status = getDocumentStatus(item.name);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "document-list-item";

    if (status === "completed") {
      button.classList.add("completed");
    } else if (status === "locked") {
      button.classList.add("locked");
    } else {
      button.classList.add("current");
    }

    if (selectedDocument?.name === item.name) {
      button.classList.add("active");
    }

    const icon = document.createElement("span");
    icon.className = "document-status-icon";
    icon.textContent = status === "completed"
      ? "✓"
      : status === "locked"
        ? "🔒"
        : "●";

    const title = document.createElement("span");
    title.className = "document-list-item-title";
    title.textContent = item.title || item.name;

    button.append(icon, title);
    button.disabled = status === "locked";

    button.addEventListener("click", () => {
      renderDocument(item);
    });

    list.appendChild(button);
  });
}

function renderDocument(item) {
  if (!item) return;

  const status = getDocumentStatus(item.name);

  const content = document.getElementById("documentContent");
  const completeButton = document.getElementById("progressCheckBtn");

  if (!content) return;

  if (status === "locked") {
    content.textContent =
      "Complete the previous document to unlock this document.";
    return;
  }

  selectedDocument = item;

  content.innerHTML = renderDocumentContent(item.content, item.name);

  if (completeButton) {
    completeButton.disabled = status === "completed";
    completeButton.textContent = status === "completed"
      ? "Completed"
      : "Mark complete";
  }

  renderDocumentList();
}

// -------------------------------------------------------------------------
// Progress actions
// -------------------------------------------------------------------------

async function markDocumentComplete() {
  if (progressBusy || !selectedDocument) {
    if (!selectedDocument) {
      setProgressMessage("Select a document first.", "error");
    }

    return;
  }

  const button = document.getElementById("progressCheckBtn");

  progressBusy = true;
  setLoading(button, true, "Saving...");
  setProgressMessage("", "");

  try {
    const data = await api(labEndpoint("/progress/complete"), {
      method: "POST",
      body: JSON.stringify({
        name: selectedDocument.name
      })
    });

    renderProgress(data);

    const nextDocument = documents.find(
      item => item.name === data.current
    );

    if (nextDocument) {
      selectedCategory = normalizeCategory(nextDocument.category);
      updateCategoryButtons();
      renderDocumentList();
      renderDocument(nextDocument);
    } else {
      const completedDocument = documents.find(
        item => item.name === selectedDocument.name
      );

      if (completedDocument) {
        renderDocument(completedDocument);
      }
    }

    setProgressMessage(
      data.complete
        ? "All RHCSA documents completed."
        : "Document completed. Next document unlocked.",
      "success"
    );

  } catch (error) {
    setProgressMessage(error.message, "error");

    try {
      await loadProgress();
      await loadDocuments();
    } catch (_) {}

  } finally {
    progressBusy = false;
    setLoading(button, false);
  }
}

async function resetProgress() {
  if (progressBusy) return;

  if (!confirm("Reset RHCSA progress and lock all documents except the first?")) {
    return;
  }

  const button = document.getElementById("progressResetBtn");

  progressBusy = true;
  setLoading(button, true, "Resetting...");
  setProgressMessage("", "");

  try {
    const data = await api(labEndpoint("/progress/reset"), {
      method: "POST"
    });

    selectedDocument = null;
    selectedCategory = "beginner";

    renderProgress(data);
    updateCategoryButtons();

    await loadDocuments();

    setProgressMessage("RHCSA progress reset.", "success");

  } catch (error) {
    setProgressMessage(error.message, "error");

  } finally {
    progressBusy = false;
    setLoading(button, false);
  }
}

// -------------------------------------------------------------------------
// Category controls
// -------------------------------------------------------------------------

function initializeCategories() {
  document.querySelectorAll(".document-category-button").forEach(button => {
    button.addEventListener("click", () => {
      selectedCategory = normalizeCategory(button.dataset.category);

      updateCategoryButtons();
      renderDocumentList();

      const categoryDocuments = getCategoryDocuments();

      const activeDocument = categoryDocuments.find(
        item => item.name === selectedDocument?.name
      );

      if (activeDocument && getDocumentStatus(activeDocument.name) !== "locked") {
        renderDocument(activeDocument);
        return;
      }

      const firstAvailable = categoryDocuments.find(
        item => getDocumentStatus(item.name) !== "locked"
      );

      if (firstAvailable) {
        renderDocument(firstAvailable);
      } else {
        selectedDocument = null;

        const content = document.getElementById("documentContent");

        if (content) {
          content.textContent =
            "No unlocked documents in this category.";
        }

        const completeButton = document.getElementById("progressCheckBtn");

        if (completeButton) {
          completeButton.disabled = true;
        }
      }
    });
  });
}

// -------------------------------------------------------------------------
// Workspace controls
// -------------------------------------------------------------------------

function initializeWorkspaceControls() {
  const workspace = document.getElementById("workspace");
  const horizontalSplitter = document.getElementById("horizontalSplitter");
  const verticalSplitter = document.getElementById("verticalSplitter");

  const terminalPanel = document.getElementById("terminalPanel");
  const documentsPanel = document.getElementById("documentsPanel");

  const terminalMaximizeButton = document.getElementById("terminalMaximizeBtn");
  const documentMaximizeButton = document.getElementById("documentMaximizeBtn");

  function maximizePanel(panel, name) {
    if (!panel) return;

    if (maximizedPanel === name) {
      panel.classList.remove("maximized");
      maximizedPanel = null;
    } else {
      terminalPanel?.classList.remove("maximized");
      documentsPanel?.classList.remove("maximized");

      panel.classList.add("maximized");
      maximizedPanel = name;
    }

    resizeTerminal();
  }

  terminalMaximizeButton?.addEventListener("click", () => {
    maximizePanel(terminalPanel, "terminal");
  });

  documentMaximizeButton?.addEventListener("click", () => {
    maximizePanel(documentsPanel, "documents");
  });

  if (horizontalSplitter && workspace) {
    let dragging = false;

    horizontalSplitter.addEventListener("pointerdown", event => {
      if (maximizedPanel) return;

      dragging = true;
      horizontalSplitter.setPointerCapture(event.pointerId);
      document.body.classList.add("resizing");
    });

    horizontalSplitter.addEventListener("pointermove", event => {
      if (!dragging) return;

      const rect = workspace.getBoundingClientRect();
      const percentage = ((event.clientX - rect.left) / rect.width) * 100;

      const value = Math.max(25, Math.min(75, percentage));

      workspace.style.gridTemplateColumns =
        `minmax(0, ${value}fr) 6px minmax(0, ${100 - value}fr)`;

      resizeTerminal();
    });

    const stopDragging = () => {
      dragging = false;
      document.body.classList.remove("resizing");
      resizeTerminal();
    };

    horizontalSplitter.addEventListener("pointerup", stopDragging);
    horizontalSplitter.addEventListener("pointercancel", stopDragging);
  }

  if (verticalSplitter) {
    let dragging = false;

    verticalSplitter.addEventListener("pointerdown", event => {
      dragging = true;
      verticalSplitter.setPointerCapture(event.pointerId);
      document.body.classList.add("resizing");
    });

    verticalSplitter.addEventListener("pointermove", event => {
      if (!dragging) return;

      const header = document.getElementById("pageHeader");
      const topControls = document.querySelector(".top-controls");
      const environmentHeading = document.querySelector(".environment-heading");

      if (!header || !topControls || !environmentHeading) return;

      const minimum = 250;
      const maximum = window.innerHeight - 250;
      const height = Math.max(
        minimum,
        Math.min(maximum, event.clientY - environmentHeading.getBoundingClientRect().top)
      );

      document.documentElement.style.setProperty(
        "--workspace-height",
        `${height}px`
      );

      resizeTerminal();
    });

    const stopDragging = () => {
      dragging = false;
      document.body.classList.remove("resizing");
      resizeTerminal();
    };

    verticalSplitter.addEventListener("pointerup", stopDragging);
    verticalSplitter.addEventListener("pointercancel", stopDragging);
  }

  window.addEventListener("resize", resizeTerminal);
}

// -------------------------------------------------------------------------
// Socket events
// -------------------------------------------------------------------------

function initializeSocketEvents() {
  socket.on("cluster_complete", data => {
    if (data.lab !== CURRENT_LAB) return;

    setProgressMessage(
      data.message || (
        data.success
          ? "RHCSA lab created successfully."
          : "RHCSA lab creation failed."
      ),
      data.success ? "success" : "error"
    );

    refreshStatus();
  });

  socket.on("lab_ready", data => {
    if (data.lab !== CURRENT_LAB) return;

    setProgressMessage(
      data.message || "RHCSA setup completed.",
      data.success ? "success" : "error"
    );

    refreshStatus();
  });

  socket.on("cluster_expired", data => {
    if (data.lab !== CURRENT_LAB) return;

    setProgressMessage(
      data.message || "RHCSA lab expired and was destroyed.",
      "error"
    );

    labReadyForTerminal = false;
    clearCountdown();
    clearTerminal();
    refreshStatus();
  });
}

// -------------------------------------------------------------------------
// Event bindings
// -------------------------------------------------------------------------

function initializeButtons() {
  document.getElementById("createClusterBtn")?.addEventListener(
    "click",
    () => clusterAction("create")
  );

  document.getElementById("stopClusterBtn")?.addEventListener(
    "click",
    () => clusterAction("stop")
  );

  document.getElementById("destroyClusterBtn")?.addEventListener(
    "click",
    () => clusterAction("destroy")
  );

  document.getElementById("refreshBtn")?.addEventListener(
    "click",
    async () => {
      await refreshStatus();
      await refreshDocuments();
    }
  );

  document.getElementById("progressCheckBtn")?.addEventListener(
    "click",
    markDocumentComplete
  );

  document.getElementById("progressResetBtn")?.addEventListener(
    "click",
    resetProgress
  );

  document.getElementById("documentsButton")?.addEventListener(
    "click",
    () => {
      const panel = document.getElementById("documentsPanel");
      if (!panel) return;

      panel.scrollIntoView({
        behavior: "smooth",
        block: "start"
      });

      panel.classList.add("documents-highlight");

      setTimeout(() => {
        panel.classList.remove("documents-highlight");
      }, 1200);
    }
  );

  const toggleDocumentListButton =
    document.getElementById("toggleDocumentListBtn");

  toggleDocumentListButton?.addEventListener("click", function () {
    const panel = document.getElementById("documentsPanel");
    if (!panel) return;

    const hidden = panel.classList.toggle("hide-document-list");

    this.textContent = hidden ? "▶" : "◀";
    this.title = hidden ? "Show document list" : "Hide document list";
    this.setAttribute("aria-label", this.title);
    this.setAttribute("aria-expanded", String(!hidden));

    resizeTerminal();
  });
}

// -------------------------------------------------------------------------
// Initialization
// -------------------------------------------------------------------------

async function initializeRhcsa() {
  initializeTerminal();
  initializeButtons();
  initializeCategories();
  initializeWorkspaceControls();
  initializeSocketEvents();

  try {
    await refreshStatus();
    await loadProgress();
    await loadDocuments();
  } catch (error) {
    setProgressMessage(error.message, "error");
  }

  setInterval(refreshStatus, 10000);
  setInterval(renderTimer, 1000);
}

document.addEventListener("DOMContentLoaded", initializeRhcsa);
