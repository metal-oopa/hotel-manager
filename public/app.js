const VALID_TOPICS = [
  "room_problem",
  "noise",
  "late_arrival",
  "early_checkin",
  "refund",
  "lost_property",
  "safety",
  "question",
];

let state = null;
let selectedRoom = null;
let drawerRenderedRoom = null;
let drawerActionsKey = null;
let drawerOptionsKey = null;
let activeTab = "arrivals";
let toastTimer = null;

// DOM refs
const el = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showToast(message, isError = false) {
  const t = el("toast");
  t.textContent = message;
  t.className = isError ? "toast error" : "toast";
  t.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
  }, 3600);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// --- Event wiring ---
el("engineBtn").addEventListener("click", async () => {
  try {
    if (state?.engine?.running) {
      await api("/api/engine/stop", { method: "POST" });
      showToast("Engine stopped.");
    } else {
      await api("/api/engine/start", { method: "POST" });
      showToast("Engine started.");
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

el("pauseBtn").addEventListener("click", async () => {
  try {
    const nextPaused = !state?.engine?.paused;
    await api("/api/engine/pause", {
      method: "POST",
      body: JSON.stringify({ paused: nextPaused }),
    });
    showToast(nextPaused ? "Autonomous actions paused." : "Autonomous actions resumed.");
  } catch (err) {
    showToast(err.message, true);
  }
});

el("closeDrawerBtn").addEventListener("click", () => {
  selectedRoom = null;
  renderRoomDrawer();
  renderBoard();
});

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeTab = btn.dataset.tab;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      const active = b.dataset.tab === activeTab;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
    });
    document.querySelectorAll(".tab-pane").forEach((p) => {
      p.hidden = p.id !== `tab-${activeTab}`;
      p.classList.toggle("active", p.id === `tab-${activeTab}`);
    });
    if (state) renderActiveTab();
  });
});

// --- Renderers ---
function renderAll() {
  if (!state) return;
  renderTopbar();
  renderErrorBanner();
  renderNotices();
  renderBoard();
  renderRoomDrawer();
  renderTabBadges();
  renderActiveTab();
  renderActivityLog();
}

function renderTopbar() {
  const { dayStatus, engine, hotelTime, hotelMinutes, staff } = state;
  const dot = el("statusDot");
  const text = el("statusText");

  if (!engine.running) {
    dot.className = "status-dot";
    text.textContent = "Engine stopped";
  } else if (dayStatus === "running") {
    dot.className = engine.paused ? "status-dot standby" : "status-dot running";
    text.textContent = engine.paused ? "Paused (monitoring)" : "Running live";
  } else if (dayStatus === "finished") {
    dot.className = "status-dot finished";
    text.textContent = "Day finished";
  } else if (engine.lastError && !engine.connected) {
    dot.className = "status-dot error";
    text.textContent = "Connection error";
  } else {
    dot.className = "status-dot standby";
    text.textContent = "Standby (no active day)";
  }

  el("hotelTime").textContent = hotelTime || "--:--";
  const pct = hotelMinutes !== null ? Math.max(0, Math.min(100, ((hotelMinutes - 360) / 960) * 100)) : 0;
  el("clockFill").style.width = `${pct}%`;
  el("clockFill").parentElement.setAttribute("aria-valuenow", String(hotelMinutes ?? 360));

  el("cleanersStat").textContent = `${staff.cleanersActive}/${staff.cleanersMax}`;
  el("repairersStat").textContent = `${staff.repairersActive}/${staff.repairersMax}`;

  el("engineBtn").textContent = engine.running ? "Stop engine" : "Start engine";
  el("engineBtn").className = engine.running ? "btn btn-secondary" : "btn btn-primary";
  el("pauseBtn").textContent = engine.paused ? "Resume automation" : "Pause automation";
  el("pauseBtn").disabled = !engine.running;
}

function renderErrorBanner() {
  const b = el("errorBanner");
  const msg = state.engine?.lastError;
  if (msg) {
    b.hidden = false;
    b.textContent = msg;
  } else {
    b.hidden = true;
  }
}

function renderNotices() {
  const wrap = el("noticeContainer");
  const active = (state.notices || []).filter((n) => !n.dismissed);
  if (active.length === 0) {
    wrap.innerHTML = "";
    return;
  }

  wrap.innerHTML = active
    .map((n) => {
      const deadline = n.parsed?.deadlineFormatted
        ? `Deadline ${n.parsed.deadlineFormatted}`
        : "No explicit deadline";
      const remaining =
        n.parsed?.deadlineMinutes != null && state.hotelMinutes != null
          ? `${n.parsed.deadlineMinutes - state.hotelMinutes} min left`
          : "";
      const actions = n.parsed?.actions || [];
      const applied = n.applied;
      return `
        <article class="notice-card">
          <div class="notice-head">
            <div class="notice-title">
              ${applied ? "Applied notice" : "Action needed — mid-day notice"}
            </div>
            <div class="item-sub">${escapeHtml(n.occurredAt || "")} — ${escapeHtml(deadline)} ${remaining ? `(${escapeHtml(remaining)})` : ""}</div>
          </div>
          <p class="notice-text">${escapeHtml(n.text)}</p>
          ${applied
          ? `<div class="chip-row">${(n.appliedActions || []).map((a) => `<span class="chip green">${escapeHtml(a)}</span>`).join("")}</div>`
          : actions.length > 0
            ? `<ul class="notice-actions-list">${actions.map((a) => `<li>${escapeHtml(a.description || a.type)}</li>`).join("")}</ul>`
            : `<p class="item-sub">${escapeHtml(n.parsed?.unmatchedWarning || "Review manually using the Controls tab.")}</p>`
        }
          <div class="notice-buttons">
            ${!applied && actions.length > 0
          ? `<button type="button" class="btn btn-primary btn-sm" data-apply-notice="${escapeHtml(n.id)}">Apply suggested plan</button>`
          : ""
        }
            <button type="button" class="btn btn-ghost btn-sm" data-dismiss-notice="${escapeHtml(n.id)}">Dismiss</button>
          </div>
        </article>
      `;
    })
    .join("");

  wrap.querySelectorAll("[data-apply-notice]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = "Applying...";
      try {
        await api(`/api/notices/${encodeURIComponent(btn.dataset.applyNotice)}/apply`, { method: "POST" });
        showToast("Notice plan applied.");
      } catch (err) {
        btn.disabled = false;
        btn.textContent = "Apply suggested plan";
        showToast(err.message, true);
      }
    });
  });

  wrap.querySelectorAll("[data-dismiss-notice]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api(`/api/notices/${encodeURIComponent(btn.dataset.dismissNotice)}/dismiss`, { method: "POST" });
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

function renderBoard() {
  const board = el("roomBoard");
  const byFloor = { 4: [], 3: [], 2: [], 1: [] };
  for (const r of state.rooms || []) {
    if (byFloor[r.floor]) byFloor[r.floor].push(r);
  }

  board.innerHTML = [4, 3, 2, 1]
    .map((floor) => {
      const floorBlocked = Boolean(state.rules?.blockedFloors?.[String(floor)]);
      const floorNoisy = Boolean(state.rules?.noisyFloors?.[String(floor)]);
      const rooms = (byFloor[floor] || []).sort((a, b) => a.unit - b.unit);
      const note = floorBlocked
        ? '<span class="floor-note blocked">Blocked</span>'
        : floor === 1
          ? '<span class="floor-note accessible">Step-free</span>'
          : floorNoisy
            ? '<span class="floor-note">Noisy</span>'
            : '<span class="floor-note">Stairs/lift</span>';

      return `
        <div class="floor-row ${floorBlocked ? "floor-blocked" : ""}" role="row">
          <div class="floor-rail">
            <span class="floor-label">Floor ${floor}</span>
            ${note}
          </div>
          ${rooms.map((r) => renderRoomBay(r)).join("")}
        </div>
      `;
    })
    .join("");

  board.querySelectorAll(".room-bay").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedRoom = btn.dataset.room;
      renderBoard();
      renderRoomDrawer();
    });
  });
}

function renderRoomBay(r) {
  let stateClass = "state-ready";
  if (r.blocked || r.hazard || r.repairNeeded) stateClass = "state-issue";
  else if (r.occupied_by) stateClass = "state-occupied";
  else if (!r.clean) stateClass = "state-dirty";

  const tags = [];
  if (r.blocked) tags.push('<span class="mini-tag danger">Blocked</span>');
  if (r.held) tags.push('<span class="mini-tag warn">Held</span>');
  if (r.cleaner_inside) tags.push('<span class="mini-tag">Cleaning</span>');
  if (r.repairInProgress) tags.push('<span class="mini-tag warn">Repairing</span>');
  else if (r.repairNeeded) tags.push('<span class="mini-tag danger">Repair due</span>');
  if (!r.clean && !r.cleaner_inside && r.cleanSlaRemainingMinutes !== null) {
    const mins = Math.max(0, Math.round(r.cleanSlaRemainingMinutes));
    tags.push(`<span class="mini-tag ${mins < 60 ? "danger" : "warn"}">Clean ${mins}m</span>`);
  }

  const label = r.occupied_by
    ? escapeHtml(r.occupantGuest || r.occupied_by)
    : !r.clean
      ? "Dirty"
      : r.blocked
        ? "Out of service"
        : "Available";

  return `
    <button
      type="button"
      role="gridcell"
      data-room="${escapeHtml(r.room)}"
      class="room-bay ${stateClass} ${selectedRoom === r.room ? "selected" : ""}"
      aria-label="Room ${escapeHtml(r.room)} ${escapeHtml(r.type)} ${label}"
    >
      <div class="bay-top">
        <span class="room-num">${escapeHtml(r.room)}</span>
        <span class="room-type">${escapeHtml(r.type)}</span>
      </div>
      <div class="bay-guest">${label}</div>
      <div class="bay-meta">${tags.join("")}</div>
    </button>
  `;
}

function renderRoomDrawer() {
  const drawer = el("roomDrawer");
  if (!selectedRoom) {
    drawer.hidden = true;
    drawerRenderedRoom = null;
    drawerActionsKey = null;
    drawerOptionsKey = null;
    return;
  }
  const r = (state.rooms || []).find((x) => x.room === selectedRoom);
  if (!r) {
    drawer.hidden = true;
    drawerRenderedRoom = null;
    drawerActionsKey = null;
    drawerOptionsKey = null;
    return;
  }

  drawer.hidden = false;
  el("drawerTitle").textContent = `Room ${r.room} (${r.type}, floor ${r.floor})`;
  const bits = [
    r.clean ? "Clean" : "Dirty",
    r.occupied_by ? `Occupied by ${r.occupantGuest || r.occupied_by} (${r.occupied_by})` : "Unoccupied",
  ];
  if (r.cleaner_inside) bits.push("Cleaner inside");
  if (r.repairInProgress) bits.push("Repair in progress");
  if (r.repairNeeded && !r.repairInProgress) bits.push(`Repair needed: ${r.repairReason || "yes"}`);
  if (r.blocked) bits.push(`Blocked: ${r.blockReason || "yes"}`);
  if (r.held) bits.push(`Held: ${r.holdReason || "yes"}`);
  el("drawerMeta").textContent = bits.join(", ");

  // Build drawer skeleton once per selected room so SSE updates never close the open dropdown
  if (drawerRenderedRoom !== r.room) {
    drawerRenderedRoom = r.room;
    drawerActionsKey = null;
    drawerOptionsKey = null;
    el("drawerBody").innerHTML = `
      <div id="drawerActions" class="drawer-actions"></div>
      <div class="inline-form">
        <select id="drBookingSelect" aria-label="Select booking to assign"></select>
        <button type="button" class="btn btn-primary btn-sm" id="drAssignBtn">Assign</button>
      </div>
    `;
    el("drAssignBtn").addEventListener("click", () => {
      const bookingId = el("drBookingSelect").value;
      if (!bookingId) return showToast("Pick a booking first.", true);
      runAction("/api/override/assign", { booking_id: bookingId, room: r.room }, `Assigned ${bookingId} to ${r.room}.`);
    });
  }

  // Update action buttons independently only when their state actually changes
  const cleanDisabled = Boolean(r.occupied_by || r.clean || r.cleaner_inside);
  const repairDisabled = Boolean(r.repairInProgress);
  const nextActionsKey = `${r.room}|${cleanDisabled}|${repairDisabled}|${Boolean(r.blocked)}|${Boolean(r.held)}`;
  if (drawerActionsKey !== nextActionsKey) {
    drawerActionsKey = nextActionsKey;
    const actionsEl = el("drawerActions");
    actionsEl.innerHTML = `
      <button type="button" class="btn btn-secondary btn-sm" id="drCleanBtn" ${cleanDisabled ? "disabled" : ""}>Send cleaner</button>
      <button type="button" class="btn btn-secondary btn-sm" id="drRepairBtn" ${repairDisabled ? "disabled" : ""}>Send repair person</button>
      ${
        r.blocked
          ? `<button type="button" class="btn btn-secondary btn-sm" id="drUnblockBtn">Unblock room</button>`
          : `<button type="button" class="btn btn-danger btn-sm" id="drBlockBtn">Block room</button>
             <button type="button" class="btn btn-danger btn-sm" id="drEvacBtn">Block & evacuate</button>`
      }
      ${
        r.held
          ? `<button type="button" class="btn btn-ghost btn-sm" id="drUnholdBtn">Release hold</button>`
          : `<button type="button" class="btn btn-ghost btn-sm" id="drHoldBtn">Hold room</button>`
      }
    `;
    el("drCleanBtn")?.addEventListener("click", () => runAction("/api/override/clean", { room: r.room }, `Cleaner sent to ${r.room}.`));
    el("drRepairBtn")?.addEventListener("click", () => runAction("/api/override/repair", { room: r.room }, `Repair sent to ${r.room}.`));
    el("drBlockBtn")?.addEventListener("click", () => runAction("/api/rules/action", { type: "block_rooms", rooms: [r.room], reason: "Manual block" }, `Room ${r.room} blocked.`));
    el("drEvacBtn")?.addEventListener("click", () => runAction("/api/rules/action", { type: "evacuate_and_block_rooms", rooms: [r.room], reason: "Manual evacuation" }, `Room ${r.room} blocked & evacuating.`));
    el("drUnblockBtn")?.addEventListener("click", () => runAction("/api/rules/action", { type: "unblock_rooms", rooms: [r.room] }, `Room ${r.room} unblocked.`));
    el("drHoldBtn")?.addEventListener("click", () => runAction("/api/rules/action", { type: "hold_rooms", rooms: [r.room], reason: "Manual hold" }, `Room ${r.room} held.`));
    el("drUnholdBtn")?.addEventListener("click", () => runAction("/api/rules/action", { type: "unhold_rooms", rooms: [r.room] }, `Released hold on room ${r.room}.`));
  }

  // Update dropdown options only when list changes AND dropdown is not focused/open
  const select = el("drBookingSelect");
  const assignableBookings = (state.bookings || []).filter((b) => !b.cancelled && !b.checkedOut);
  const nextOptionsKey = `${r.room}|${assignableBookings.map((b) => `${b.booking_id}:${b.guest}:${b.room_type}`).join(",")}`;
  if (select && drawerOptionsKey !== nextOptionsKey && document.activeElement !== select) {
    const prevValue = select.value;
    drawerOptionsKey = nextOptionsKey;
    const opts = assignableBookings
      .map((b) => `<option value="${escapeHtml(b.booking_id)}">${escapeHtml(b.booking_id)} — ${escapeHtml(b.guest)} (${escapeHtml(b.room_type)})</option>`)
      .join("");
    select.innerHTML = `<option value="">Assign booking to room ${escapeHtml(r.room)}...</option>${opts}`;
    if (prevValue && assignableBookings.some((b) => b.booking_id === prevValue)) {
      select.value = prevValue;
    }
  }
}

async function runAction(url, body, okMsg) {
  try {
    await api(url, { method: "POST", body: JSON.stringify(body) });
    showToast(okMsg);
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderTabBadges() {
  const activeBookings = (state.bookings || []).filter((b) => !b.cancelled && !b.checkedOut);
  const unreplied = (state.messages || []).filter((m) => !m.replied).length;
  const openTasks = (state.rooms || []).filter((r) => !r.clean || r.repairNeeded).length;

  el("arrivalsBadge").textContent = String(activeBookings.length);
  el("messagesBadge").textContent = String(unreplied);
  el("staffBadge").textContent = String(openTasks);
}

function renderActiveTab() {
  if (activeTab === "arrivals") renderArrivalsTab();
  else if (activeTab === "messages") renderMessagesTab();
  else if (activeTab === "staff") renderStaffTab();
  else if (activeTab === "controls") renderControlsTab();
  else if (activeTab === "events") renderEventsTab();
}

function renderArrivalsTab() {
  const pane = el("tab-arrivals");
  const bookings = (state.bookings || []).filter((b) => !b.cancelled && !b.checkedOut);
  if (bookings.length === 0) {
    pane.innerHTML = '<div class="empty-state">No active bookings yet. They will appear here once a hotel day starts.</div>';
    return;
  }

  pane.innerHTML = bookings
    .map((b) => {
      const notes = b.constraints?.notes || [];
      const statusChip = b.waiting
        ? '<span class="chip red">Waiting for room</span>'
        : b.inHouse
          ? `<span class="chip blue">In house (${escapeHtml(b.room || "?")})</span>`
          : b.room
            ? `<span class="chip green">Assigned ${escapeHtml(b.room)}</span>`
            : '<span class="chip amber">Unassigned</span>';
      const timing = b.inHouse
        ? `Checkout ${escapeHtml(b.checkout_due || "--")}`
        : `Arrival ${escapeHtml(b.arrival_time || "--")}`;

      return `
        <article class="item-card ${b.waiting ? "danger" : ""}">
          <div class="item-head">
            <span class="item-title">${escapeHtml(b.guest)} <span class="mono" style="font-weight:400;color:var(--ink-muted)">${escapeHtml(b.booking_id)}</span></span>
            <span class="item-sub">${timing}</span>
          </div>
          <div class="chip-row">
            ${statusChip}
            <span class="chip">${escapeHtml(b.room_type)}</span>
            ${b.step_free ? '<span class="chip green">Step-free</span>' : ""}
            ${b.children > 0 ? `<span class="chip">${b.children} child${b.children > 1 ? "ren" : ""}</span>` : ""}
            ${notes.filter((n) => !n.startsWith("step_free")).map((n) => `<span class="chip amber">${escapeHtml(n)}</span>`).join("")}
          </div>
          ${b.comment ? `<div class="item-comment">${escapeHtml(b.comment)}</div>` : ""}
        </article>
      `;
    })
    .join("");
}

function renderMessagesTab() {
  const pane = el("tab-messages");
  const messages = state.messages || [];
  if (messages.length === 0) {
    pane.innerHTML = '<div class="empty-state">No guest messages received yet.</div>';
    return;
  }

  pane.innerHTML = messages
    .map((m) => {
      const topics = m.replyPayload?.topics || m.analysis?.topics || [];
      const escalated = m.replyPayload?.escalate ?? m.analysis?.escalate;
      const slaChip = m.replied
        ? `<span class="chip green">Replied ${escapeHtml(m.repliedAt || "")}</span>`
        : m.slaRemainingMinutes != null
          ? `<span class="chip ${m.slaRemainingMinutes < 20 ? "red" : "amber"}">${Math.max(0, Math.round(m.slaRemainingMinutes))}m SLA left</span>`
          : '<span class="chip amber">Pending</span>';

      return `
        <article class="item-card ${!m.replied ? "urgent" : ""}">
          <div class="item-head">
            <span class="item-title">${escapeHtml(m.guest || m.booking_id || "Guest")} ${m.room ? `(Room ${escapeHtml(m.room)})` : ""}</span>
            <span class="item-sub">${escapeHtml(m.occurredAt || "")}</span>
          </div>
          <div class="item-comment">${escapeHtml(m.text)}</div>
          <div class="chip-row">
            ${slaChip}
            ${topics.map((t) => `<span class="chip ${t === "safety" || t === "refund" ? "red" : "blue"}">${escapeHtml(t)}</span>`).join("")}
            ${escalated ? '<span class="chip red">Escalated</span>' : '<span class="chip">Not escalated</span>'}
          </div>
          ${m.replied && m.replyPayload?.text
          ? `<div class="item-sub" style="padding-top:2px"><strong>Reply:</strong> ${escapeHtml(m.replyPayload.text)}</div>`
          : `<button type="button" class="btn btn-secondary btn-sm" data-open-reply="${escapeHtml(m.message_id)}">Send manual reply</button>`
        }
          ${m.replyError ? `<div class="item-sub" style="color:var(--issue-ink)">${escapeHtml(m.replyError)}</div>` : ""}
        </article>
      `;
    })
    .join("");

  pane.querySelectorAll("[data-open-reply]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.openReply;
      const text = prompt(`Manual reply text for message ${id} (never promise a refund!):`);
      if (!text) return;
      const rawTopics = prompt(`Topics (comma-separated from: ${VALID_TOPICS.join(", ")}):`, "question");
      const topics = (rawTopics || "question").split(",").map((s) => s.trim()).filter(Boolean);
      const escalate = topics.includes("safety") || topics.includes("refund");
      runAction("/api/override/reply", { message_id: id, text, topics, escalate }, `Reply sent to ${id}.`);
    });
  });
}

function renderStaffTab() {
  const pane = el("tab-staff");
  const dirtyRooms = (state.rooms || [])
    .filter((r) => !r.clean)
    .sort((a, b) => (a.cleanSlaRemainingMinutes ?? 999) - (b.cleanSlaRemainingMinutes ?? 999));
  const repairRooms = (state.rooms || [])
    .filter((r) => r.repairNeeded || r.repairInProgress)
    .sort((a, b) => (a.repairSlaRemainingMinutes ?? 999) - (b.repairSlaRemainingMinutes ?? 999));

  pane.innerHTML = `
    <div class="control-group">
      <h3>Repairs (${state.staff.repairersActive}/${state.staff.repairersMax} active)</h3>
      ${repairRooms.length === 0
      ? '<p class="item-sub">No pending or active repairs.</p>'
      : repairRooms
        .map(
          (r) => `
            <div class="item-card ${r.repairUrgency === "safety" ? "danger" : ""}">
              <div class="item-head">
                <span class="item-title">Room ${escapeHtml(r.room)}</span>
                <span class="item-sub">${r.repairInProgress ? "Repair in progress" : r.repairSlaRemainingMinutes != null ? `${Math.max(0, Math.round(r.repairSlaRemainingMinutes))}m SLA left` : "Queued"}</span>
              </div>
              <div class="item-sub">${escapeHtml(r.repairReason || "Reported issue")}</div>
              ${!r.repairInProgress ? `<button type="button" class="btn btn-secondary btn-sm" data-repair-room="${escapeHtml(r.room)}">Dispatch repair</button>` : ""}
            </div>`
        )
        .join("")
    }
    </div>
    <div class="control-group">
      <h3>Housekeeping queue (${state.staff.cleanersActive}/${state.staff.cleanersMax} active)</h3>
      ${dirtyRooms.length === 0
      ? '<p class="item-sub">All rooms are clean.</p>'
      : dirtyRooms
        .map(
          (r) => `
            <div class="item-card">
              <div class="item-head">
                <span class="item-title">Room ${escapeHtml(r.room)} (${escapeHtml(r.type)})</span>
                <span class="item-sub">${r.cleaner_inside ? "Cleaner inside" : r.cleanSlaRemainingMinutes != null ? `${Math.max(0, Math.round(r.cleanSlaRemainingMinutes))}m SLA left` : "Dirty"}</span>
              </div>
              <div class="item-sub">${r.occupied_by ? "Occupied — wait until checkout!" : "Vacant"}</div>
              ${!r.cleaner_inside && !r.occupied_by ? `<button type="button" class="btn btn-secondary btn-sm" data-clean-room="${escapeHtml(r.room)}">Dispatch cleaner</button>` : ""}
            </div>`
        )
        .join("")
    }
    </div>
  `;

  pane.querySelectorAll("[data-clean-room]").forEach((btn) =>
    btn.addEventListener("click", () => runAction("/api/override/clean", { room: btn.dataset.cleanRoom }, `Cleaner sent to ${btn.dataset.cleanRoom}.`))
  );
  pane.querySelectorAll("[data-repair-room]").forEach((btn) =>
    btn.addEventListener("click", () => runAction("/api/override/repair", { room: btn.dataset.repairRoom }, `Repair sent to ${btn.dataset.repairRoom}.`))
  );
}

function renderControlsTab() {
  const pane = el("tab-controls");
  const r = state.rules || {};
  // Avoid rebuilding controls while user is actively typing in an input inside this pane!
  if (pane.dataset.rendered === "true" && pane.contains(document.activeElement)) return;
  pane.dataset.rendered = "true";

  const activeBlockedFloors = Object.keys(r.blockedFloors || {});
  const activeBlockedRooms = Object.keys(r.blockedRooms || {});

  pane.innerHTML = `
    <div class="control-group">
      <h3>Active rules summary</h3>
      <div class="chip-row">
        ${activeBlockedFloors.map((f) => `<span class="chip red">Floor ${escapeHtml(f)} blocked</span>`).join("")}
        ${activeBlockedRooms.map((rm) => `<span class="chip red">Room ${escapeHtml(rm)} blocked</span>`).join("")}
        ${r.elevatorOutage?.active ? `<span class="chip amber">Lift outage (max floor ${escapeHtml(r.elevatorOutage.blockNewAssignmentsAboveFloor)})</span>` : ""}
        ${!activeBlockedFloors.length && !activeBlockedRooms.length && !r.elevatorOutage?.active ? '<span class="item-sub">No active blocks or outages.</span>' : ""}
      </div>
      <div class="inline-form">
        <label class="checkbox-row">
          <input type="checkbox" id="ctrlAutoNotice" ${r.noticeAutoApply ? "checked" : ""} />
          Auto-apply high-confidence notices
        </label>
        <button type="button" class="btn btn-ghost btn-sm" id="ctrlClearRules">Clear all rules</button>
      </div>
    </div>

    <div class="control-group">
      <h3>Block or reopen a floor (notice helper)</h3>
      <div class="inline-form">
        <select id="ctrlFloor">
          <option value="1">Floor 1</option>
          <option value="2">Floor 2</option>
          <option value="3">Floor 3</option>
          <option value="4">Floor 4</option>
        </select>
        <button type="button" class="btn btn-danger btn-sm" id="ctrlEvacFloor">Block & evacuate</button>
        <button type="button" class="btn btn-secondary btn-sm" id="ctrlBlockFloor">Block only</button>
        <button type="button" class="btn btn-ghost btn-sm" id="ctrlUnblockFloor">Reopen</button>
      </div>
    </div>

    <div class="control-group">
      <h3>Staff capacity override</h3>
      <div class="inline-form">
        <label>Max cleaners
          <input type="number" id="ctrlCleaners" min="0" max="2" value="${state.staff.cleanersMax}" style="width:68px" />
        </label>
        <label>Max repairers
          <input type="number" id="ctrlRepairers" min="0" max="1" value="${state.staff.repairersMax}" style="width:68px" />
        </label>
        <button type="button" class="btn btn-primary btn-sm" id="ctrlSaveStaff">Apply</button>
      </div>
    </div>

    <div class="control-group">
      <h3>Hold rooms quota (VIP or group)</h3>
      <div class="inline-form">
        <input type="number" id="ctrlHoldQty" min="1" max="10" value="2" style="width:60px" />
        <select id="ctrlHoldType">
          <option value="any">Any type</option>
          <option value="single">Single</option>
          <option value="double">Double</option>
          <option value="family">Family</option>
        </select>
        <button type="button" class="btn btn-secondary btn-sm" id="ctrlAddHold">Hold rooms</button>
      </div>
    </div>

    <div class="control-group">
      <h3>Day & state management</h3>
      <div class="inline-form">
        <button type="button" class="btn btn-secondary btn-sm" id="ctrlTickNow">Poll now</button>
        <button type="button" class="btn btn-danger btn-sm" id="ctrlResetState">Reset local day state</button>
      </div>
      <p class="item-sub">API: <span class="mono">${escapeHtml(state.engine.apiBase)}</span> | AI: ${state.engine.aiEnabled ? escapeHtml(state.engine.aiProvider) : "off (deterministic)"}</p>
    </div>
  `;

  el("ctrlAutoNotice").addEventListener("change", (e) =>
    fetch("/api/rules", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ noticeAutoApply: e.target.checked }) })
      .then(() => showToast(`Auto-apply notices: ${e.target.checked ? "on" : "off"}`))
  );
  el("ctrlClearRules").addEventListener("click", () =>
    fetch("/api/rules", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clearAllRules: true }) })
      .then(() => showToast("Cleared all active rules."))
  );
  el("ctrlEvacFloor").addEventListener("click", () => {
    const f = Number(el("ctrlFloor").value);
    runAction("/api/rules/action", { type: "evacuate_and_block_floors", floors: [f], reason: "Manual floor evacuation" }, `Floor ${f} blocked & evacuating.`);
  });
  el("ctrlBlockFloor").addEventListener("click", () => {
    const f = Number(el("ctrlFloor").value);
    runAction("/api/rules/action", { type: "block_floors", floors: [f], reason: "Manual floor block" }, `Floor ${f} blocked.`);
  });
  el("ctrlUnblockFloor").addEventListener("click", () => {
    const f = Number(el("ctrlFloor").value);
    runAction("/api/rules/action", { type: "unblock_floors", floors: [f] }, `Floor ${f} reopened.`);
  });
  el("ctrlSaveStaff").addEventListener("click", () => {
    fetch("/api/rules", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxCleaners: Number(el("ctrlCleaners").value), maxRepairers: Number(el("ctrlRepairers").value) }),
    }).then(() => showToast("Updated staff limits."));
  });
  el("ctrlAddHold").addEventListener("click", () => {
    runAction("/api/rules/action", { type: "hold_quota", count: Number(el("ctrlHoldQty").value), roomType: el("ctrlHoldType").value, description: "Manual room hold" }, "Hold quota added.");
  });
  el("ctrlTickNow").addEventListener("click", () => runAction("/api/engine/tick", {}, "Polled API."));
  el("ctrlResetState").addEventListener("click", () => {
    if (confirm("Clear local state (last event cursor, tracked SLA timers, rules)? Use when starting a fresh day.")) {
      runAction("/api/engine/reset", {}, "Local state reset.");
    }
  });
}

function renderEventsTab() {
  const pane = el("tab-events");
  const events = state.events || [];
  if (events.length === 0) {
    pane.innerHTML = '<div class="empty-state">No events received yet.</div>';
    return;
  }
  pane.innerHTML = events
    .slice(0, 80)
    .map(
      (ev) => `
      <div class="item-card">
        <div class="item-head">
          <span class="item-title mono">#${escapeHtml(ev.event_id)} ${escapeHtml(ev.type)}</span>
          <span class="item-sub">${escapeHtml(ev.occurred_at || "")}</span>
        </div>
        <div class="mono" style="color:var(--ink-muted);word-break:break-word">${escapeHtml(JSON.stringify(ev.data || {}))}</div>
      </div>`
    )
    .join("");
}

function renderActivityLog() {
  const m = state.metrics || {};
  el("metricAssigned").textContent = `${m.assignmentsSent || 0} assigned`;
  el("metricCleaned").textContent = `${m.cleansDispatched || 0} cleans sent`;
  el("metricRepaired").textContent = `${m.repairsDispatched || 0} repairs sent`;
  el("metricReplied").textContent = `${m.repliesSent || 0} replied`;
  el("metricEscalated").textContent = `${m.escalationsSent || 0} escalated`;
  el("metricRequests").textContent = `${state.engine?.apiStats?.requests || 0} API calls`;

  const log = state.activityLog || [];
  el("activityLog").innerHTML =
    log.length === 0
      ? '<div class="empty-state" style="padding:12px">Activity will stream here once running.</div>'
      : log
        .slice(0, 80)
        .map(
          (entry) => `
          <div class="log-row level-${escapeHtml(entry.level)}">
            <span class="log-time">${escapeHtml(entry.hotelTime)}</span>
            <span class="log-cat">${escapeHtml(entry.category)}</span>
            <span class="log-msg">${escapeHtml(entry.message)}</span>
          </div>`
        )
        .join("");
}

// --- Live SSE Connection ---
function connectStream() {
  const es = new EventSource("/api/stream");
  es.onmessage = (e) => {
    try {
      state = JSON.parse(e.data);
      renderAll();
    } catch {
      // Ignore malformed chunk
    }
  };
  es.onerror = () => {
    // EventSource auto-reconnects; fallback fetch keeps screen fresh
    fetch("/api/dashboard")
      .then((r) => r.json())
      .then((d) => {
        state = d;
        renderAll();
      })
      .catch(() => { });
  };
}

connectStream();
