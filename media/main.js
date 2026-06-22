(function () {
  const vscode = acquireVsCodeApi();
  const messagesEl = document.getElementById("messages");
  const inputEl = document.getElementById("input");
  const sendBtn = document.getElementById("sendBtn");
  const attachBtn = document.getElementById("attachBtn");
  const proposalBar = document.getElementById("proposalBar");
  const proposalText = document.getElementById("proposalText");
  const acceptBtn = document.getElementById("acceptBtn");
  const rejectBtn = document.getElementById("rejectBtn");
  const cancelBtn = document.getElementById("cancelBtn");
  const chipsEl = document.getElementById("chips");
  const atDropdown = document.getElementById("atDropdown");
  const activityListEl = document.getElementById("activityList");

  // ── Attachment chips ──────────────────────────────────────────────────────
  /** @type {Array<{label: string, relativePath: string, isFolder: boolean}>} */
  let attachments = [];

  function renderChips() {
    chipsEl.innerHTML = "";
    for (const att of attachments) {
      const chip = document.createElement("div");
      chip.className = "chip";
      chip.title = att.relativePath;
      const icon = document.createElement("span");
      icon.className = "chip-icon";
      icon.textContent = att.isFolder ? "📁" : "📎";
      const label = document.createElement("span");
      label.className = "chip-label";
      label.textContent = att.label.length > 30 ? "\u2026" + att.label.slice(-28) : att.label;
      const remove = document.createElement("button");
      remove.className = "chip-remove";
      remove.textContent = "\u00d7";
      remove.setAttribute("aria-label", "Remove " + att.label);
      remove.addEventListener("click", () => {
        attachments = attachments.filter((a) => a.relativePath !== att.relativePath);
        vscode.postMessage({ type: "removeAttachment", relativePath: att.relativePath });
        renderChips();
      });
      chip.appendChild(icon);
      chip.appendChild(label);
      chip.appendChild(remove);
      chipsEl.appendChild(chip);
    }
  }

  // ── @ autocomplete dropdown ───────────────────────────────────────────────
  let atActive = false;
  let atStart = -1;
  /** @type {Array<{label: string, description: string}>} */
  let atSuggestions = [];
  let atSelectedIdx = 0;

  function showAtDropdown(suggestions) {
    atSuggestions = suggestions;
    atSelectedIdx = 0;
    atDropdown.innerHTML = "";
    if (!suggestions.length) { hideAtDropdown(); return; }
    suggestions.forEach((s, i) => {
      const item = document.createElement("div");
      item.className = "at-item" + (i === 0 ? " selected" : "");
      item.dataset.idx = String(i);
      const labelEl = document.createElement("span");
      labelEl.className = "at-label";
      labelEl.textContent = s.label;
      const descEl = document.createElement("span");
      descEl.className = "at-desc";
      descEl.textContent = s.description;
      item.appendChild(labelEl);
      item.appendChild(descEl);
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        applyAtSuggestion(i);
      });
      atDropdown.appendChild(item);
    });
    atDropdown.classList.remove("hidden");
    atActive = true;
  }

  function hideAtDropdown() {
    atDropdown.classList.add("hidden");
    atDropdown.innerHTML = "";
    atActive = false;
    atSuggestions = [];
    atSelectedIdx = 0;
  }

  function updateAtSelection(idx) {
    atSelectedIdx = Math.max(0, Math.min(idx, atSuggestions.length - 1));
    Array.from(atDropdown.children).forEach((el, i) => {
      el.classList.toggle("selected", i === atSelectedIdx);
    });
  }

  function applyAtSuggestion(idx) {
    const s = atSuggestions[idx];
    if (!s) return;
    hideAtDropdown();

    // Remove the @prefix text from the textarea
    const val = inputEl.value;
    const afterCaret = val.slice(inputEl.selectionStart);
    inputEl.value = val.slice(0, atStart) + afterCaret;
    inputEl.selectionStart = inputEl.selectionEnd = atStart;

    if (s.label === "@workspace" || s.label === "@active") {
      // Insert as a plain token the model will see
      const token = s.label + " ";
      const cur = inputEl.selectionStart;
      inputEl.value = inputEl.value.slice(0, cur) + token + inputEl.value.slice(cur);
      inputEl.selectionStart = inputEl.selectionEnd = cur + token.length;
    } else {
      // Treat as a file attachment chip
      const att = { label: s.label, relativePath: s.label, isFolder: s.description === "Folder" };
      if (!attachments.some((a) => a.relativePath === att.relativePath)) {
        attachments.push(att);
        renderChips();
      }
    }
    inputEl.focus();
  }

  // ── Input events ──────────────────────────────────────────────────────────
  inputEl.addEventListener("input", () => {
    const val = inputEl.value;
    const caret = inputEl.selectionStart ?? val.length;
    const textBefore = val.slice(0, caret);
    const atMatch = textBefore.match(/@([^\s@]*)$/);
    if (atMatch) {
      atStart = caret - atMatch[0].length;
      vscode.postMessage({ type: "queryFiles", prefix: atMatch[1] });
    } else {
      hideAtDropdown();
    }
  });

  inputEl.addEventListener("keydown", (e) => {
    if (atActive) {
      if (e.key === "ArrowDown") { e.preventDefault(); updateAtSelection(atSelectedIdx + 1); return; }
      if (e.key === "ArrowUp")   { e.preventDefault(); updateAtSelection(atSelectedIdx - 1); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applyAtSuggestion(atSelectedIdx); return; }
      if (e.key === "Escape") { e.preventDefault(); hideAtDropdown(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  document.addEventListener("mousedown", (e) => {
    if (!atDropdown.contains(e.target) && e.target !== inputEl) hideAtDropdown();
  });

  // ── Attach button ─────────────────────────────────────────────────────────
  attachBtn.addEventListener("click", () => {
    vscode.postMessage({ type: "openFilePicker" });
  });
  // ── Bubble helpers ────────────────────────────────────────────────────────
  let currentBubble = null;

  function addBubble(role, text) {
    const div = document.createElement("div");
    div.className = "bubble " + role;
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return div;
  }

  function replayHistory(history) {
    messagesEl.innerHTML = "";
    currentBubble = null;
    for (const entry of history || []) {
      if (!entry || !entry.role) continue;
      if (entry.role === "user") addBubble("user", String(entry.content || ""));
      else if (entry.role === "assistant") addBubble("assistant", String(entry.content || ""));
      else if (entry.role === "system") addBubble("system", String(entry.content || ""));
    }
  }

  function ensureAssistantBubble() {
    if (!currentBubble) currentBubble = addBubble("assistant", "");
    return currentBubble;
  }

  function setStatus(text) {
    let el = document.getElementById("statusLine");
    if (!el) {
      el = document.createElement("div");
      el.id = "statusLine";
      el.className = "status";
      messagesEl.appendChild(el);
    }
    el.textContent = text;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function addActivity(text, level) {
    if (!activityListEl || !text) return;
    const row = document.createElement("div");
    row.className = "activity-row" + (level === "warning" ? " warning" : "");
    const ts = document.createElement("span");
    ts.className = "activity-ts";
    ts.textContent = new Date().toLocaleTimeString();
    const msg = document.createElement("span");
    msg.className = "activity-msg";
    msg.textContent = text;
    row.appendChild(ts);
    row.appendChild(msg);
    activityListEl.appendChild(row);
    activityListEl.scrollTop = activityListEl.scrollHeight;
  }

  // ── Send ──────────────────────────────────────────────────────────────────
  function send() {
    const text = inputEl.value.trim();
    if (!text && attachments.length === 0) return;

    let displayText = text;
    if (attachments.length > 0) {
      const attLine = attachments.map((a) => (a.isFolder ? "📁 " : "📎 ") + a.label).join("  ");
      displayText = text ? text + "\n" + attLine : attLine;
    }
    addBubble("user", displayText || "(attachments only)");

    vscode.postMessage({
      type: "userMessage",
      text: text || "(see attachments)",
      attachments: attachments.map(({ label, relativePath }) => ({ label, relativePath })),
    });

    inputEl.value = "";
    attachments = [];
    renderChips();
    hideAtDropdown();
  }

  sendBtn.addEventListener("click", send);

  // ── Approval buttons ──────────────────────────────────────────────────────
  acceptBtn.addEventListener("click", () => {
    vscode.postMessage({ type: "accept" });
    proposalBar.classList.add("hidden");
    proposalBar.classList.remove("sensitive");
  });
  rejectBtn.addEventListener("click", () => {
    vscode.postMessage({ type: "reject" });
    proposalBar.classList.add("hidden");
    proposalBar.classList.remove("sensitive");
  });
  cancelBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "cancel" });
  });

  // ── Extension → webview messages ──────────────────────────────────────────
  window.addEventListener("message", (event) => {
    const msg = event.data;
    switch (msg.type) {
      case "attachmentAdded": {
        if (!attachments.some((a) => a.relativePath === msg.relativePath)) {
          attachments.push({ label: msg.label, relativePath: msg.relativePath, isFolder: !!msg.isFolder });
          renderChips();
        }
        break;
      }
      case "fileSuggestions": {
        showAtDropdown(msg.suggestions || []);
        break;
      }
      case "plan": {
        const lines = msg.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
        addBubble("system", "Plan:\n" + lines);
        break;
      }
      case "stepStart":
        addBubble("system", `Step ${msg.index}/${msg.total}: ${msg.title}`);
        break;
      case "assistantStart":
        currentBubble = null;
        break;
      case "assistantDelta":
        ensureAssistantBubble().textContent += msg.text;
        messagesEl.scrollTop = messagesEl.scrollHeight;
        break;
      case "assistantEnd":
        if (currentBubble && !currentBubble.textContent.trim()) currentBubble.remove();
        currentBubble = null;
        break;
      case "toolStatus":
        setStatus(msg.text);
        break;
      case "activity":
        addActivity(msg.text, msg.level);
        break;
      case "status":
        setStatus(msg.text);
        break;
      case "proposal":
        proposalText.textContent = msg.sensitive
          ? `\u26A0 ${msg.label} — ${msg.detail}`
          : `${msg.label}: ${msg.detail}`;
        proposalBar.classList.toggle("sensitive", !!msg.sensitive);
        proposalBar.classList.remove("hidden");
        break;
      case "commandOutput":
        addBubble("output", msg.text);
        break;
      case "applied":
        addBubble("system", `Applied edit to ${msg.filePath}.`);
        break;
      case "rejected":
        addBubble("system", `Skipped: ${msg.label}.`);
        break;
      case "cleared":
        messagesEl.innerHTML = "";
        if (activityListEl) activityListEl.innerHTML = "";
        attachments = [];
        renderChips();
        currentBubble = null;
        break;
      case "history":
        replayHistory(msg.history);
        break;
      case "error":
        addBubble("error", msg.text);
        break;
    }
  });
})();
