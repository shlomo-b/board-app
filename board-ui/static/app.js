const boardSelect = document.getElementById("board-select");
const boardEl = document.getElementById("board");
const statusEl = document.getElementById("status");
const createCardBtn = document.getElementById("create-card");
const createBoardBtn = document.getElementById("create-board");
const renameBoardBtn = document.getElementById("rename-board");
const deleteBoardBtn = document.getElementById("delete-board");
const modal = document.getElementById("modal");
const modalForm = document.getElementById("modal-form");
const modalTitle = document.getElementById("modal-title");
const modalFields = document.getElementById("modal-fields");
const modalDelete = document.getElementById("modal-delete");
const modalCancel = document.getElementById("modal-cancel");
const themeToggle = document.getElementById("theme-toggle");

let boards = [];
let current = null;
let modalMode = null;
let editingCard = null;
let suppressClick = false;
let pointerBusy = false;
let renderPending = false;
let modalOpenedAt = 0;
let actionFromPointer = false;
let me = null;
let currentView = "boards";
let currentAccount = null;

function timeRow(label, iso) {
  const when = formatTime(iso);
  if (!when) return null;
  const row = document.createElement("div");
  row.className = "card-time";
  const name = document.createElement("span");
  name.className = "card-time-label";
  name.textContent = label;
  const value = document.createElement("span");
  value.className = "card-time-value";
  value.textContent = when;
  row.append(name, value);
  return row;
}

function formatTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function uid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const rnd = Math.random() * 16 | 0;
    const value = ch === "x" ? rnd : (rnd & 0x3) | 0x8;
    return value.toString(16);
  });
}

const MAX_STEPS = 20;

function cardSteps(card) {
  if (Array.isArray(card?.steps) && card.steps.length) {
    return card.steps.map((item) => String(item).trim()).filter(Boolean);
  }
  const task = String(card?.task || "").trim();
  if (!task) return [];
  return task.split("\n").map((line) => line.replace(/^\d+[.)]\s*/, "").trim()).filter(Boolean);
}

function formatTask(steps) {
  return steps.map((item, index) => `${index + 1}. ${item}`).join("\n");
}

function applyTheme(dark) {
  document.documentElement.classList.toggle("dark", dark);
  localStorage.setItem("board-theme", dark ? "dark" : "light");
  themeToggle.checked = dark;
}

applyTheme(localStorage.getItem("board-theme") === "dark");
themeToggle.addEventListener("change", () => applyTheme(themeToggle.checked));

function showStatus(message) {
  statusEl.hidden = !message;
  statusEl.textContent = message || "";
}

const loginScreen = document.getElementById("login-screen");
const appScreen = document.getElementById("app-screen");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
function renderMongoStatus(mongo) {
  const el = document.getElementById("mongo-status");
  const info = mongo || {};
  const name = info.name === "mongodb-atlas" ? "mongodb-atlas" : "mongodb";
  const connected = Boolean(info.connected);
  el.textContent = `${name}: ${connected ? "Connected" : "Disconnected"}`;
  el.classList.toggle("down", !connected);
}

function showLogin() {
  loginScreen.hidden = false;
  appScreen.hidden = true;
}

function isAdmin() {
  return Boolean(me && me.can_admin);
}

function isViewer() {
  return Boolean(me && me.role === "viewer");
}

function roleLabel(role) {
  return role === "admin" ? "Admin" : "View";
}

function showApp(info) {
  me = info || {};
  loginScreen.hidden = true;
  appScreen.hidden = false;
  document.getElementById("welcome-user").textContent = me.user ? `Welcome, ${me.user}` : "";
  renderMongoStatus(me.mongodb);
  document.getElementById("admin-nav").hidden = !isAdmin();
  applyWriteAccess();
  startIdleWatch();
  const hash = (location.hash || "#/boards").replace(/^#\/?/, "");
  const view = hash === "users" || hash === "service-accounts" ? hash : "boards";
  setBoardsOpen(localStorage.getItem("board-boards-open") !== "false");
  setAdminOpen(view !== "boards" || localStorage.getItem("board-admin-open") === "true");
  showView(view);
}

function setNavOpen(toggleId, childrenId, storageKey, open) {
  const toggle = document.getElementById(toggleId);
  const children = document.getElementById(childrenId);
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  children.hidden = !open;
  localStorage.setItem(storageKey, open ? "true" : "false");
}

function setBoardsOpen(open) {
  setNavOpen("boards-toggle", "boards-children", "board-boards-open", open);
}

function setAdminOpen(open) {
  setNavOpen("admin-toggle", "admin-children", "board-admin-open", open);
}

function fillBoardNav() {
  const list = document.getElementById("boards-children");
  list.innerHTML = "";
  if (!boards.length) {
    const empty = document.createElement("div");
    empty.className = "sidenav-empty";
    empty.textContent = "No boards yet";
    list.appendChild(empty);
    return;
  }
  for (const board of boards) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "sidenav-item nested";
    item.dataset.boardId = board.id;
    item.textContent = board.name;
    if (current && board.id === current.id && currentView === "boards") item.classList.add("active");
    item.addEventListener("click", () => {
      showView("boards");
      loadBoard(board.id).catch((err) => showStatus(err.message));
    });
    list.appendChild(item);
  }
}

function expiresLabel(token) {
  if (token.expired) return "Expired";
  if (!token.expiresAt) return "Never";
  return formatTime(token.expiresAt) || "Never";
}

function applyWriteAccess() {
  const viewer = isViewer();
  createBoardBtn.hidden = viewer;
  createCardBtn.hidden = viewer;
  renameBoardBtn.hidden = viewer || !current;
  deleteBoardBtn.hidden = viewer || !current;
}

const AUTO_LOGOUT_TIME = 3 * 60 * 1000;
const WARNING_TIME = 30 * 1000;
const idle = { timer: null, warningTimer: null, lastActivity: Date.now(), warningOpen: false, running: false };

function openIdleWarning() {
  idle.warningOpen = true;
  closeModal();
  const dialog = document.getElementById("idle-dialog");
  if (!dialog.open) dialog.showModal();
}

function closeIdleWarning() {
  const dialog = document.getElementById("idle-dialog");
  if (dialog.open) dialog.close();
}

function stopIdleWatch() {
  idle.running = false;
  idle.warningOpen = false;
  clearTimeout(idle.timer);
  clearTimeout(idle.warningTimer);
  closeIdleWarning();
  window.removeEventListener("mousemove", onActivity);
  window.removeEventListener("keydown", onActivity);
  window.removeEventListener("mousedown", onActivity);
  window.removeEventListener("touchstart", onActivity);
  window.removeEventListener("scroll", onActivity);
  document.removeEventListener("visibilitychange", onVisibility);
  window.removeEventListener("focus", onFocus);
}

function idleExpired() {
  return Date.now() - idle.lastActivity >= AUTO_LOGOUT_TIME;
}

function resetIdleTimer() {
  if (!idle.running) return;
  idle.lastActivity = Date.now();
  clearTimeout(idle.timer);
  clearTimeout(idle.warningTimer);
  if (idle.warningOpen) {
    idle.warningOpen = false;
    closeIdleWarning();
  }
  idle.timer = setTimeout(leaveApp, AUTO_LOGOUT_TIME);
  idle.warningTimer = setTimeout(openIdleWarning, AUTO_LOGOUT_TIME - WARNING_TIME);
}

function onActivity() {
  resetIdleTimer();
}

function onVisibility() {
  if (document.visibilityState !== "visible") return;
  if (idleExpired()) leaveApp();
  else resetIdleTimer();
}

function onFocus() {
  if (idleExpired()) leaveApp();
  else resetIdleTimer();
}

function startIdleWatch() {
  stopIdleWatch();
  idle.running = true;
  window.addEventListener("mousemove", onActivity);
  window.addEventListener("keydown", onActivity);
  window.addEventListener("mousedown", onActivity);
  window.addEventListener("touchstart", onActivity);
  window.addEventListener("scroll", onActivity);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onFocus);
  resetIdleTimer();
}

async function leaveApp() {
  stopIdleWatch();
  closeModal();
  try {
    await api("/api/logout", { method: "POST" });
  } catch (_err) {
    /* already signed out */
  }
  current = null;
  me = null;
  currentAccount = null;
  document.getElementById("username").value = "";
  document.getElementById("password").value = "";
  document.getElementById("welcome-user").textContent = "";
  showLogin();
}

async function api(path, options) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (response.status === 401 && path !== "/api/login") {
    showLogin();
  }
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = await response.json();
      detail = body.detail || detail;
    } catch (_err) {
      /* keep status text */
    }
    throw new Error(detail);
  }
  if (response.status === 204) return null;
  return response.json();
}

function fillSelect() {
  boardSelect.innerHTML = "";
  if (!boards.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No boards yet";
    boardSelect.appendChild(option);
    fillBoardNav();
    return;
  }
  for (const board of boards) {
    const option = document.createElement("option");
    option.value = board.id;
    option.textContent = board.name;
    if (current && board.id === current.id) option.selected = true;
    boardSelect.appendChild(option);
  }
  fillBoardNav();
}

function render() {
  if (pointerBusy) {
    renderPending = true;
    return;
  }
  renderPending = false;
  boardEl.innerHTML = "";
  createCardBtn.disabled = !current;
  applyWriteAccess();
  if (!current) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Create a board to start.";
    boardEl.appendChild(empty);
    return;
  }
  current.columns.forEach((column, columnIndex) => {
    const columnEl = document.createElement("section");
    columnEl.className = "column";
    columnEl.dataset.index = String(columnIndex);

    const head = document.createElement("div");
    head.className = "column-head";
    const name = document.createElement("h2");
    name.className = "column-name";
    name.textContent = column.name;
    head.append(name);
    if (!isViewer()) {
      const pencil = document.createElement("button");
      pencil.className = "icon-btn";
      pencil.type = "button";
      pencil.title = "Rename column";
      pencil.setAttribute("aria-label", `Rename ${column.name}`);
      pencil.textContent = "✎";
      pencil.addEventListener("click", () => startRename(columnIndex, head, name, pencil));
      head.append(pencil);
    }

    const cards = document.createElement("div");
    cards.className = "cards";
    cards.addEventListener("dragover", (event) => {
      event.preventDefault();
      columnEl.classList.add("over");
    });
    cards.addEventListener("dragleave", () => columnEl.classList.remove("over"));
    cards.addEventListener("drop", (event) => onDrop(event, columnIndex));

    column.cards.forEach((card, cardIndex) => {
      const cardEl = document.createElement("article");
      cardEl.className = "card";
      cardEl.draggable = !isViewer();
      const times = document.createElement("div");
      times.className = "card-times";
      const opened = timeRow("Opened", card.createdAt);
      if (opened) times.appendChild(opened);
      if (times.childElementCount) cardEl.appendChild(times);
      const titleEl = document.createElement("div");
      titleEl.className = "card-title";
      titleEl.textContent = card.title;
      cardEl.appendChild(titleEl);
      const steps = cardSteps(card);
      if (steps.length) {
        const taskEl = document.createElement("div");
        taskEl.className = "card-task";
        const label = document.createElement("span");
        label.className = "card-kicker";
        label.textContent = "Mission";
        const list = document.createElement("ol");
        list.className = "card-steps";
        steps.forEach((item) => {
          const row = document.createElement("li");
          row.textContent = item;
          list.appendChild(row);
        });
        taskEl.append(label, list);
        cardEl.appendChild(taskEl);
      }
      if (!isViewer()) {
        const actions = document.createElement("div");
        actions.className = "card-actions";
        actions.append(
          cardAction("Edit", () => openCard(columnIndex, cardIndex), "", cardEl),
          cardAction("Clone", () => cloneCard(columnIndex, cardIndex), "", cardEl),
          cardAction("Delete", () => deleteCard(columnIndex, cardIndex), "danger", cardEl),
        );
        cardEl.appendChild(actions);
      }
      cardEl.addEventListener("pointerdown", (event) => {
        if (event.target.closest(".card-action")) cardEl.draggable = false;
      });
      cardEl.addEventListener("dragstart", (event) => {
        if (event.target.closest(".card-action")) {
          event.preventDefault();
          return;
        }
        suppressClick = true;
        cardEl.classList.add("dragging");
        event.dataTransfer.setData("text/plain", `${columnIndex}:${cardIndex}`);
        event.dataTransfer.effectAllowed = "move";
      });
      cardEl.addEventListener("dragend", () => {
        cardEl.classList.remove("dragging");
        cardEl.draggable = !isViewer();
        setTimeout(() => {
          suppressClick = false;
        }, 0);
      });
      cardEl.addEventListener("click", (event) => {
        if (event.target.closest(".card-action")) return;
        cardEl.draggable = !isViewer();
        if (suppressClick) {
          suppressClick = false;
          return;
        }
        if (!isViewer()) openCard(columnIndex, cardIndex);
      });
      cards.appendChild(cardEl);
    });

    columnEl.append(head, cards);
    boardEl.appendChild(columnEl);
  });
}

function startRename(columnIndex, head, nameEl, pencil) {
  const input = document.createElement("input");
  input.className = "column-name-input";
  input.value = current.columns[columnIndex].name;
  input.maxLength = 60;
  nameEl.replaceWith(input);
  pencil.hidden = true;
  input.focus();
  input.select();

  const finish = async (save) => {
    input.removeEventListener("blur", onBlur);
    input.removeEventListener("keydown", onKey);
    const next = input.value.trim();
    if (save && next && next !== current.columns[columnIndex].name) {
      current.columns[columnIndex].name = next;
      const ok = await persist();
      if (!ok) return;
    }
    render();
  };
  const onBlur = () => finish(true);
  const onKey = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      finish(false);
    }
  };
  input.addEventListener("blur", onBlur);
  input.addEventListener("keydown", onKey);
}

async function onDrop(event, targetColumn) {
  event.preventDefault();
  const raw = event.dataTransfer.getData("text/plain");
  const [fromColumn, fromCard] = raw.split(":").map(Number);
  document.querySelectorAll(".column.over").forEach((el) => el.classList.remove("over"));
  if (Number.isNaN(fromColumn) || Number.isNaN(fromCard)) return;
  const [card] = current.columns[fromColumn].cards.splice(fromCard, 1);
  if (!card) return;
  current.columns[targetColumn].cards.push(card);
  render();
  await persist();
}

async function persist() {
  try {
    current = await api(`/api/boards/${current.id}`, {
      method: "PUT",
      body: JSON.stringify({ name: current.name, columns: current.columns }),
    });
    showStatus("");
    return true;
  } catch (err) {
    showStatus(`Could not save to Atlas: ${err.message}`);
    await loadBoard(current.id);
    return false;
  }
}

async function loadBoards(selectId) {
  boards = await api("/api/boards");
  if (selectId) {
    await loadBoard(selectId);
  } else if (boards.length) {
    await loadBoard(boards[0].id);
  } else {
    current = null;
    fillSelect();
    render();
  }
}

async function loadBoard(id) {
  current = await api(`/api/boards/${id}`);
  fillSelect();
  render();
}

function field(label, id, tag, value, extra) {
  const wrap = document.createElement("div");
  wrap.className = "field";
  const lab = document.createElement("label");
  lab.htmlFor = id;
  lab.textContent = label;
  const input = document.createElement(tag);
  input.id = id;
  input.value = value || "";
  Object.assign(input, extra);
  wrap.append(lab, input);
  return wrap;
}

function numberStepRows(list) {
  [...list.children].forEach((row, index) => {
    row.querySelector(".step-num").textContent = `${index + 1}.`;
  });
}

function addStepRow(list, value) {
  if (list.children.length >= MAX_STEPS) return;
  const row = document.createElement("div");
  row.className = "step-row";
  const num = document.createElement("span");
  num.className = "step-num";
  const input = document.createElement("input");
  input.className = "step-input";
  input.type = "text";
  input.maxLength = 200;
  input.placeholder = "Do this";
  input.autocomplete = "off";
  input.value = value || "";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn-text danger step-remove";
  remove.setAttribute("aria-label", "Remove step");
  remove.textContent = "×";
  remove.addEventListener("click", () => {
    row.remove();
    if (!list.children.length) addStepRow(list, "");
    numberStepRows(list);
  });
  row.append(num, input, remove);
  list.appendChild(row);
  numberStepRows(list);
}

function stepsField(steps) {
  const wrap = document.createElement("div");
  wrap.className = "field steps-field";
  wrap.id = "field-steps";
  const lab = document.createElement("label");
  lab.textContent = "Mission";
  const list = document.createElement("div");
  list.className = "steps-list";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "btn-text add-step";
  add.textContent = "+ Add step";
  add.addEventListener("click", () => {
    addStepRow(list, "");
    list.lastElementChild?.querySelector("input")?.focus();
  });
  const initial = steps && steps.length ? steps : [""];
  initial.forEach((item) => addStepRow(list, item));
  wrap.append(lab, list, add);
  return wrap;
}

function readSteps() {
  return [...document.querySelectorAll("#field-steps .step-input")]
    .map((input) => input.value.trim())
    .filter(Boolean);
}

function openModal({ title, mode, card, allowDelete, values }) {
  modalMode = mode;
  editingCard = card || null;
  modalTitle.textContent = title;
  modalFields.innerHTML = "";
  const data = values || {};
  if (mode === "board" || mode === "rename-board") {
    modalFields.appendChild(field("Board name", "field-name", "input", data.name, { required: true, maxLength: 80, autocomplete: "off" }));
  } else if (mode === "service-account") {
    modalFields.appendChild(field("Name", "field-name", "input", data.name, { required: true, maxLength: 80, autocomplete: "off" }));
    const wrap = document.createElement("div");
    wrap.className = "field";
    const lab = document.createElement("label");
    lab.htmlFor = "field-role";
    lab.textContent = "Role";
    const select = document.createElement("select");
    select.id = "field-role";
    [["viewer", "View — read boards only"], ["admin", "Admin — full board access"]].forEach(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    });
    wrap.append(lab, select);
    modalFields.appendChild(wrap);
  } else if (mode === "token") {
    modalFields.appendChild(field("Token name", "field-name", "input", data.name || "Token", { required: true, maxLength: 80, autocomplete: "off" }));
    const wrap = document.createElement("div");
    wrap.className = "field";
    const lab = document.createElement("label");
    lab.htmlFor = "field-expires";
    lab.textContent = "Expiration";
    const select = document.createElement("select");
    select.id = "field-expires";
    [["day", "1 day"], ["month", "1 month"], ["year", "1 year"], ["never", "Never"]].forEach(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      if (value === "never") option.selected = true;
      select.appendChild(option);
    });
    wrap.append(lab, select);
    modalFields.appendChild(wrap);
  } else {
    const times = document.createElement("div");
    times.className = "card-times";
    const opened = timeRow("Opened", data.createdAt);
    if (opened) times.appendChild(opened);
    if (times.childElementCount) modalFields.appendChild(times);
    modalFields.appendChild(field("Title", "field-title", "input", data.title, { required: true, maxLength: 200, autocomplete: "off" }));
    modalFields.appendChild(stepsField(cardSteps(data)));
  }
  modalDelete.hidden = !allowDelete;
  modal.hidden = false;
  modalOpenedAt = Date.now();
  modalFields.querySelector("input, textarea, select").focus();
}

function closeModal() {
  modal.hidden = true;
  modalMode = null;
  editingCard = null;
}

createBoardBtn.addEventListener("click", () => {
  openModal({ title: "Create board", mode: "board" });
});

renameBoardBtn.addEventListener("click", () => {
  if (!current) return;
  openModal({ title: "Rename board", mode: "rename-board", values: { name: current.name } });
});

createCardBtn.addEventListener("click", () => {
  if (!current) return;
  openModal({ title: "Create", mode: "card" });
});

deleteBoardBtn.addEventListener("click", async () => {
  if (!current) return;
  if (!confirm(`Delete board “${current.name}”?`)) return;
  try {
    await api(`/api/boards/${current.id}`, { method: "DELETE" });
    current = null;
    await loadBoards();
  } catch (err) {
    showStatus(err.message);
  }
});

function cardAction(label, onClick, extraClass, cardEl) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = extraClass ? `card-action ${extraClass}` : "card-action";
  button.textContent = label;
  button.draggable = false;
  const run = (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  };
  button.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    actionFromPointer = false;
    if (cardEl) cardEl.draggable = false;
  });
  button.addEventListener("pointerup", (event) => {
    if (event.button !== 0) return;
    actionFromPointer = true;
    if (cardEl) cardEl.draggable = !isViewer();
    run(event);
  });
  button.addEventListener("mousedown", (event) => event.stopPropagation());
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (actionFromPointer) {
      actionFromPointer = false;
      return;
    }
    run(event);
  });
  return button;
}

async function deleteCard(columnIndex, cardIndex) {
  const card = current.columns[columnIndex].cards[cardIndex];
  if (!card) return;
  current.columns[columnIndex].cards.splice(cardIndex, 1);
  render();
  await persist();
}

function cloneCard(columnIndex, cardIndex) {
  const card = current.columns[columnIndex].cards[cardIndex];
  if (!card) return;
  const steps = cardSteps(card);
  openModal({
    title: "Clone task",
    mode: "clone-card",
    values: { title: card.title, task: formatTask(steps), steps },
    card: { columnIndex, cardIndex },
    allowDelete: false,
  });
  const titleInput = document.getElementById("field-title");
  if (titleInput) {
    titleInput.focus();
    titleInput.select();
  }
}

function openCard(columnIndex, cardIndex) {
  const card = current.columns[columnIndex].cards[cardIndex];
  if (!card) return;
  if (!card.createdAt) {
    card.createdAt = new Date().toISOString();
    persist();
  }
  openModal({
    title: "Edit task",
    mode: "edit-card",
    values: card,
    card: { columnIndex, cardIndex },
    allowDelete: true,
  });
}

modalCancel.addEventListener("click", closeModal);
modal.addEventListener("click", (event) => {
  if (Date.now() - modalOpenedAt < 300) return;
  if (event.target === modal) closeModal();
});

modalDelete.addEventListener("click", async () => {
  if (!editingCard) return;
  current.columns[editingCard.columnIndex].cards.splice(editingCard.cardIndex, 1);
  closeModal();
  render();
  await persist();
});

modalForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    if (modalMode === "board") {
      const name = document.getElementById("field-name").value.trim();
      if (!name) return;
      const created = await api("/api/boards", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      closeModal();
      await loadBoards(created.id);
      return;
    }
    if (modalMode === "rename-board") {
      const name = document.getElementById("field-name").value.trim();
      if (!name || !current) return;
      current.name = name;
      closeModal();
      const ok = await persist();
      if (!ok) return;
      const listed = boards.find((board) => board.id === current.id);
      if (listed) listed.name = current.name;
      fillSelect();
      return;
    }
    if (modalMode === "service-account") {
      const name = document.getElementById("field-name").value.trim();
      const role = document.getElementById("field-role").value;
      if (!name) return;
      const created = await api("/api/service-accounts", {
        method: "POST",
        body: JSON.stringify({ name, role }),
      });
      closeModal();
      await openServiceAccount(created.id);
      return;
    }
    if (modalMode === "token") {
      const name = document.getElementById("field-name").value.trim() || "Token";
      if (!currentAccount) return;
      const expires = document.getElementById("field-expires").value;
      const created = await api(`/api/service-accounts/${currentAccount.id}/tokens`, {
        method: "POST",
        body: JSON.stringify({ name, expires }),
      });
      closeModal();
      await openServiceAccount(currentAccount.id);
      showNewToken(created.token);
      return;
    }
    const title = document.getElementById("field-title").value.trim();
    const steps = readSteps();
    const task = formatTask(steps);
    if (!title) return;
    const now = new Date().toISOString();
    if (modalMode === "card") {
      current.columns[0].cards.push({ id: uid(), title, task, steps, createdAt: now });
    } else if (modalMode === "clone-card" && editingCard) {
      current.columns[editingCard.columnIndex].cards.splice(editingCard.cardIndex + 1, 0, {
        id: uid(),
        title,
        task,
        steps,
        createdAt: now,
      });
    } else if (modalMode === "edit-card" && editingCard) {
      const target = current.columns[editingCard.columnIndex].cards[editingCard.cardIndex];
      target.title = title;
      target.task = task;
      target.steps = steps;
      delete target.updatedAt;
      if (!target.createdAt) target.createdAt = now;
      delete target.description;
    }
    closeModal();
    render();
    await persist();
  } catch (err) {
    showStatus(err.message);
  }
});

document.addEventListener("pointerdown", () => {
  pointerBusy = true;
}, true);
document.addEventListener("pointerup", () => {
  pointerBusy = false;
  if (renderPending) render();
}, true);
document.addEventListener("pointercancel", () => {
  pointerBusy = false;
  if (renderPending) render();
}, true);

boardSelect.addEventListener("change", () => {
  if (boardSelect.value) loadBoard(boardSelect.value).catch((err) => showStatus(err.message));
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.hidden = true;
  try {
    const data = await api("/api/login", {
      method: "POST",
      body: JSON.stringify({
        username: document.getElementById("username").value,
        password: document.getElementById("password").value,
      }),
    });
    showApp(data);
    await loadBoards();
  } catch (err) {
    loginError.textContent = err.message;
    loginError.hidden = false;
  }
});

document.getElementById("logout").addEventListener("click", () => leaveApp());
document.getElementById("idle-stay").addEventListener("click", () => resetIdleTimer());
document.getElementById("idle-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  resetIdleTimer();
});

function showSamlLogin(enabled) {
  document.getElementById("saml-login").hidden = !enabled;
  document.getElementById("login-or").hidden = !enabled;
}

if (new URLSearchParams(window.location.search).get("sso") === "success") {
  window.history.replaceState({}, document.title, window.location.pathname);
}

fetch("/remote/saml/status")
  .then((res) => res.json())
  .then((data) => showSamlLogin(Boolean(data.enabled)))
  .catch(() => showSamlLogin(false));

function showView(view) {
  if ((view === "users" || view === "service-accounts") && !isAdmin()) view = "boards";
  currentView = view;
  document.getElementById("boards-view").hidden = view !== "boards";
  document.getElementById("users-view").hidden = view !== "users";
  document.getElementById("service-accounts-view").hidden = view !== "service-accounts";
  document.getElementById("page-title").textContent =
    view === "users" ? "Users" : view === "service-accounts" ? "Service accounts" : "Boards";
  if (view === "users" || view === "service-accounts") setAdminOpen(true);
  document.querySelectorAll(".sidenav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.view === view);
  });
  document.getElementById("boards-toggle").classList.toggle("active", view === "boards");
  document.getElementById("admin-toggle").classList.toggle("active", view === "users" || view === "service-accounts");
  fillBoardNav();
  location.hash = `#/${view}`;
  showStatus("");
  if (view === "users") loadUsers().catch((err) => showStatus(err.message));
  if (view === "service-accounts") loadServiceAccounts().catch((err) => showStatus(err.message));
}

function rolePill(role) {
  const pill = document.createElement("span");
  pill.className = `role-pill${role === "viewer" ? " view" : ""}`;
  pill.textContent = roleLabel(role);
  return pill;
}

function emptyRow(columns, text) {
  const row = document.createElement("tr");
  row.className = "empty-row";
  const cell = document.createElement("td");
  cell.colSpan = columns;
  cell.textContent = text;
  row.appendChild(cell);
  return row;
}

async function loadUsers() {
  const users = await api("/api/users");
  const body = document.getElementById("users-body");
  body.innerHTML = "";
  if (!users.length) {
    body.appendChild(emptyRow(4, "No users yet."));
    return;
  }
  for (const user of users) {
    const row = document.createElement("tr");
    row.append(
      cell(user.name),
      cell(user.email || "—"),
      cellNode(rolePill(user.role)),
      cell(user.source),
    );
    body.appendChild(row);
  }
}

function cell(text) {
  const td = document.createElement("td");
  td.textContent = text;
  return td;
}

function cellNode(node) {
  const td = document.createElement("td");
  td.appendChild(node);
  return td;
}

async function loadServiceAccounts() {
  currentAccount = null;
  document.getElementById("sa-list-panel").hidden = false;
  document.getElementById("sa-detail-panel").hidden = true;
  document.getElementById("token-once").hidden = true;
  const accounts = await api("/api/service-accounts");
  const body = document.getElementById("sa-body");
  body.innerHTML = "";
  if (!accounts.length) {
    body.appendChild(emptyRow(4, "No service accounts yet. Add one to create a token."));
    return;
  }
  for (const account of accounts) {
    const row = document.createElement("tr");
    row.className = "clickable";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "btn-text";
    open.textContent = "Open";
    open.addEventListener("click", (event) => {
      event.stopPropagation();
      openServiceAccount(account.id).catch((err) => showStatus(err.message));
    });
    row.append(
      cell(account.name),
      cellNode(rolePill(account.role)),
      cell(String(account.tokenCount)),
      cellNode(open),
    );
    row.addEventListener("click", () => openServiceAccount(account.id).catch((err) => showStatus(err.message)));
    body.appendChild(row);
  }
}

async function openServiceAccount(id) {
  currentAccount = await api(`/api/service-accounts/${id}`);
  document.getElementById("sa-list-panel").hidden = true;
  document.getElementById("sa-detail-panel").hidden = false;
  document.getElementById("sa-detail-name").textContent = currentAccount.name;
  document.getElementById("sa-detail-meta").textContent =
    `${roleLabel(currentAccount.role)} · created ${formatTime(currentAccount.createdAt) || "just now"}`;
  const body = document.getElementById("token-body");
  body.innerHTML = "";
  const tokens = currentAccount.tokens || [];
  if (!tokens.length) {
    body.appendChild(emptyRow(6, "No tokens yet. Add a token to call the API."));
    return;
  }
  for (const token of tokens) {
    const row = document.createElement("tr");
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "btn-text danger";
    revoke.textContent = "Revoke";
    revoke.addEventListener("click", async () => {
      if (!confirm(`Revoke token “${token.name}”?`)) return;
      try {
        await api(`/api/service-accounts/${currentAccount.id}/tokens/${token.id}`, { method: "DELETE" });
        document.getElementById("token-once").hidden = true;
        await openServiceAccount(currentAccount.id);
      } catch (err) {
        showStatus(err.message);
      }
    });
    row.append(
      cell(token.name),
      cell(token.prefix),
      cell(formatTime(token.createdAt) || "—"),
      cell(expiresLabel(token)),
      cell(formatTime(token.lastUsedAt) || "Never"),
      cellNode(revoke),
    );
    body.appendChild(row);
  }
}

function showNewToken(token) {
  const box = document.getElementById("token-once");
  document.getElementById("token-once-value").textContent = token;
  box.hidden = false;
}

document.getElementById("boards-toggle").addEventListener("click", () => {
  const open = document.getElementById("boards-toggle").getAttribute("aria-expanded") !== "true";
  setBoardsOpen(open);
  if (open) showView("boards");
});

document.getElementById("admin-toggle").addEventListener("click", () => {
  const open = document.getElementById("admin-toggle").getAttribute("aria-expanded") !== "true";
  setAdminOpen(open);
});

document.querySelectorAll(".sidenav-item[data-view]").forEach((item) => {
  item.addEventListener("click", () => showView(item.dataset.view));
});

document.getElementById("create-sa").addEventListener("click", () => {
  openModal({ title: "Add service account", mode: "service-account" });
});

document.getElementById("sa-back").addEventListener("click", () => {
  loadServiceAccounts().catch((err) => showStatus(err.message));
});

document.getElementById("add-sa-token").addEventListener("click", () => {
  if (!currentAccount) return;
  openModal({ title: "Add token", mode: "token" });
});

document.getElementById("delete-sa").addEventListener("click", async () => {
  if (!currentAccount) return;
  if (!confirm(`Delete service account “${currentAccount.name}”? Tokens will stop working.`)) return;
  try {
    await api(`/api/service-accounts/${currentAccount.id}`, { method: "DELETE" });
    await loadServiceAccounts();
  } catch (err) {
    showStatus(err.message);
  }
});

document.getElementById("copy-token").addEventListener("click", async () => {
  const value = document.getElementById("token-once-value").textContent;
  try {
    await navigator.clipboard.writeText(value);
  } catch (_err) {
    showStatus("Copy the token from the box.");
  }
});

api("/api/me")
  .then(async (info) => {
    showApp(info);
    await loadBoards();
  })
  .catch(() => showLogin());
