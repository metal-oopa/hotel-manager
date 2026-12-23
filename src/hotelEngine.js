import { EventEmitter } from "node:events";
import { normalizeRoomId, ROOM_BY_ID, VALID_TOPICS } from "./config.js";
import { HotelApiClient } from "./apiClient.js";
import { HotelStateStore } from "./stateStore.js";
import { enrichConstraintsWithAi } from "./constraints.js";
import { analyzeMessageDeterministic, analyzeMessageWithAi, scrubRefundPromise } from "./messageAnalyzer.js";
import { parseNotice, parseNoticeWithAi } from "./noticeParser.js";
import { computeRoomAssignments } from "./allocator.js";
import { planCleanDispatches, planRepairDispatches } from "./scheduler.js";
import { formatHotelMinutes, parseHotelMinutes } from "./time.js";

export class HotelEngine extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.store = new HotelStateStore(config);
    this.store.load();

    this.api = new HotelApiClient({
      baseUrl: config.hotelApiBase,
      apiKey: config.hotelApiKey,
      maxRps: config.maxRps,
      onHotelTime: (raw) => this._handleHotelTime(raw),
      logger: {
        warn: (msg) => this._log("warn", "api", msg),
      },
    });

    this.running = false;
    this.paused = false; // If true, still polls & displays live state, does NOT send autonomous mutations
    this.connected = false;
    this.lastError = null;
    this.lastTickAt = null;
    this.lastRoomsFetchMs = 0;
    this.lastBookingsFetchMs = 0;
    this.lastStatusFetchMs = 0;
    this._timer = null;
    this._ticking = false;
    this._aiEnrichedBookings = new Set();
    this._loggedSchemas = new Set();
    this._msgRetryAfterMs = new Map();
    this._lastBookingsTotal = null;
    this.runLogger = null;
  }

  setRunLogger(logger) {
    this.runLogger = logger;
  }

  _diag(tag, obj) {
    const key = `${tag}`;
    if (this._loggedSchemas.has(key)) return;
    this._loggedSchemas.add(key);
    try {
      const msg = `[SCHEMA:${tag}] ${JSON.stringify(obj).slice(0, 1200)}`;
      if (this.runLogger) this.runLogger.write(msg);
      console.log(msg);
    } catch {
      // ignore
    }
  }

  _handleHotelTime(raw) {
    const prev = this.store.hotelMinutes;
    const next = parseHotelMinutes(raw);
    // Detect brand new hotel day if clock jumps dramatically backward (e.g. 22:00 -> 06:00)
    if (prev !== null && next !== null && prev - next > 180) {
      this._log("warn", "system", `Detected new hotel day (clock jumped ${formatHotelMinutes(prev)} -> ${formatHotelMinutes(next)}). Resetting local state.`);
      this.store.resetInMemory();
      this._aiEnrichedBookings.clear();
      this._loggedSchemas.clear();
      this._msgRetryAfterMs.clear();
      this._lastBookingsTotal = null;
      this.lastRoomsFetchMs = 0;
      this.lastBookingsFetchMs = 0;
    }
    this.store.updateHotelTime(raw);
  }

  _log(level, category, message, meta = null) {
    const entry = this.store.log(level, category, message, meta);
    const prefix = `[${entry.hotelTime}] [${category.toUpperCase()}]`;
    if (level === "error") console.error(`${prefix} ${message}`);
    else if (level === "notice") console.warn(`\n========== ${prefix} ==========\n${message}\n======================================\n`);
    else if (level === "warn") console.warn(`${prefix} ${message}`);
    else console.log(`${prefix} ${message}`);
    return entry;
  }

  start() {
    if (this.running) return;
    if (!this.config.hotelApiKey) {
      this._log("error", "system", "Missing HOTEL_API_KEY in .env. Engine running in standby until configured.");
    }
    this.running = true;
    this._log("info", "system", `Hotel engine started (API: ${this.config.hotelApiBase}, maxRps: ${this.config.maxRps}, autoApplyNotice: ${this.store.rules.noticeAutoApply}).`);
    this._scheduleNext(50);
    this.emitUpdate();
  }

  stop() {
    this.running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this.store.saveNow();
    this._log("info", "system", "Hotel engine stopped.");
    this.emitUpdate();
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this._log("info", "system", this.paused ? "Autonomous actions paused (still monitoring live)." : "Autonomous actions resumed.");
    this.emitUpdate();
  }

  resetState() {
    this.store.resetInMemory();
    this.store.saveNow();
    this._aiEnrichedBookings.clear();
    this._loggedSchemas.clear();
    this._msgRetryAfterMs.clear();
    this._lastBookingsTotal = null;
    this.lastRoomsFetchMs = 0;
    this.lastBookingsFetchMs = 0;
    this.lastStatusFetchMs = 0;
    this._log("info", "system", "Local state cleared. Ready for a fresh hotel day.");
    this.emitUpdate();
  }

  updateConnection({ baseUrl, apiKey }) {
    if (baseUrl) {
      this.config.hotelApiBase = String(baseUrl).replace(/\/+$/, "");
      this.api.setBaseUrl(this.config.hotelApiBase);
    }
    if (apiKey) {
      this.config.hotelApiKey = String(apiKey).trim();
      this.api.setApiKey(this.config.hotelApiKey);
    }
    this.lastError = null;
    this._log("info", "system", `API endpoint updated to ${this.config.hotelApiBase}.`);
    this.emitUpdate();
  }

  _scheduleNext(delayMs) {
    if (!this.running) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this.runTick();
    }, delayMs);
  }

  async runTick() {
    if (this._ticking) {
      // CRITICAL: Never drop the polling loop if a manual action (e.g. applyNoticePlan) holds _ticking!
      if (this.running) this._scheduleNext(400);
      return;
    }
    this._ticking = true;
    this.lastTickAt = new Date().toISOString();
    let nextDelay = this.config.pollIntervalMs;

    try {
      // 1. Check status periodically (or always while in standby / finished)
      const nowMs = Date.now();
      const needStatus =
        this.store.dayStatus !== "running" ||
        nowMs - this.lastStatusFetchMs >= 10000;

      if (needStatus) {
        this.lastStatusFetchMs = nowMs;
        const statusRes = await this.api.getStatus();
        this.connected = true;
        this.lastError = null;

        const finished = isStatusFinished(statusRes);
        if (finished) {
          if (this.store.dayStatus !== "finished") {
            this.store.dayStatus = "finished";
            this.store.saveNow();
            this._log("info", "system", "Hotel day finished! Stopping autonomous actions.");
          }
          this.emitUpdate();
          nextDelay = 5000;
          return;
        }

        if (this.store.dayStatus !== "running") {
          const prevStatus = this.store.dayStatus;
          this.store.dayStatus = "running";
          this._log("info", "system", `Connected to active hotel day (hotel time: ${this.store.hotelMinutes !== null ? formatHotelMinutes(this.store.hotelMinutes) : "--:--"}).`);
          // If coming back from "finished", reset for new day!
          if (prevStatus === "finished") {
            this.store.resetInMemory();
            this.store.dayStatus = "running";
            this._aiEnrichedBookings.clear();
          }
          this.lastRoomsFetchMs = 0;
          this.lastBookingsFetchMs = 0;
        }
      }

      // 2. Always drain event stream first (real-time ground truth!)
      const eventResults = await this._drainEvents();
      const sawRoomChange = eventResults.some((r) =>
        ["guest.arrived", "guest.checked_out", "cleaning.finished", "repair.finished"].includes(r.kind)
      );
      const sawUnknownBooking = eventResults.some((r) => r.needsBookingsRefresh);

      // 3. Refresh /rooms regularly or immediately when room-state events arrive
      if (sawRoomChange || !this.store.apiRoomsSynced || nowMs - this.lastRoomsFetchMs >= this.config.roomsRefreshMs) {
        this.lastRoomsFetchMs = nowMs;
        const roomsRes = await this.api.getRooms();
        this._diag("rooms", {
          keys: roomsRes && typeof roomsRes === "object" ? Object.keys(roomsRes) : typeof roomsRes,
          count: Array.isArray(roomsRes) ? roomsRes.length : roomsRes?.rooms?.length ?? null,
        });
        this.store.applyRoomsSnapshot(roomsRes);
        this._detectRejectedAssignments();
      }

      // 4. Refresh /bookings periodically (or immediately if an unknown booking appeared!)
      if (sawUnknownBooking || !this.store.apiBookingsSynced || nowMs - this.lastBookingsFetchMs >= this.config.bookingsRefreshMs) {
        this.lastBookingsFetchMs = nowMs;
        await this._refreshBookings();
      }

      // 5. Analyze new notices immediately (even while paused!)
      await this._processPendingNotices();

      // 6. Optional AI enrichment for new booking comments
      if (this.config.ai.enabled) {
        await this._enrichNewBookingComments();
      }

      // 7. Execute autonomous decisions unless paused
      if (!this.paused && this.store.dayStatus === "running") {
        await this._processMessages();
        await this._processAssignments();
        await this._processRepairs();
        await this._processCleaning();
      }

      // 8. Check approaching SLAs and log alerts
      this._checkSlaWarnings();

      this.emitUpdate();
    } catch (err) {
      if (err.isNoDayRunning) {
        if (this.store.dayStatus !== "standby") {
          this.store.dayStatus = "standby";
          this._log("info", "system", "No hotel day is running right now. Waiting in standby.");
        }
        this.connected = true;
        this.lastError = "No hotel day is running yet. Start a practice or final day on the Azzurro interview page.";
        nextDelay = 3000;
      } else if (err.isDayFinished) {
        this.store.dayStatus = "finished";
        this.connected = true;
        this.lastError = null;
        this._log("info", "system", "Hotel day has finished.");
        nextDelay = 5000;
      } else {
        this.connected = false;
        this.lastError = err.message || String(err);
        this._log("error", "api", `Poll error: ${this.lastError}`);
        nextDelay = Math.max(this.config.pollIntervalMs, 3000);
      }
      this.emitUpdate();
    } finally {
      this._ticking = false;
      if (this.running) this._scheduleNext(nextDelay);
    }
  }

  async _drainEvents() {
    const results = [];
    for (let page = 0; page < 5; page++) {
      const before = this.store.lastEventId;
      const res = await this.api.getEvents(before);
      const events = Array.isArray(res) ? res : res?.events || [];
      this._diag("events", {
        keys: res && typeof res === "object" ? Object.keys(res) : typeof res,
        count: events.length,
        next: res?.next ?? res?.next_after ?? null,
        sampleEvent: events[0] || null,
      });

      if (events.length === 0) {
        break;
      }

      for (const ev of events) {
        results.push(this.store.applyEvent(ev));
      }

      const nextCursor = res?.next ?? res?.next_after ?? res?.next_cursor;
      if (nextCursor !== undefined && nextCursor !== null && nextCursor !== before) {
        this.store.lastEventId = nextCursor;
      }

      if (events.length < 50) break;
      if (this.store.lastEventId === before) break;
    }
    return results;
  }

  /**
   * Fetch /bookings with automatic pagination detection (supports next/next_cursor/page/offset)
   * and log exact response shape once per day so truncated/paginated reports are never missed.
   */
  async _refreshBookings() {
    const allBookings = [];
    const seenCursors = new Set();
    let query = "";
    let pages = 0;

    while (pages < 10) {
      pages += 1;
      const res = await this.api.getBookings(query);
      const list = Array.isArray(res)
        ? res
        : res?.bookings || res?.data || res?.items || res?.results || [];

      if (pages === 1) {
        this._diag("bookings", {
          keys: res && typeof res === "object" ? Object.keys(res) : typeof res,
          count: list.length,
          total: res?.total ?? res?.total_count ?? res?.count ?? null,
          next: res?.next ?? res?.next_cursor ?? res?.next_page ?? res?.cursor ?? null,
          has_more: res?.has_more ?? null,
          page: res?.page ?? null,
          pages: res?.pages ?? null,
          total_pages: res?.total_pages ?? null,
          sample: list[0] || null,
          lastSample: list.length > 1 ? list[list.length - 1] : null,
        });
      }

      const prevCount = allBookings.length;
      const existingIds = new Set(allBookings.map((b) => String(b?.booking_id ?? b?.id ?? "")));
      for (const item of list) {
        const itemId = String(item?.booking_id ?? item?.id ?? "");
        if (!itemId || !existingIds.has(itemId)) {
          allBookings.push(item);
          if (itemId) existingIds.add(itemId);
        }
      }
      // Guard against endpoints that ignore pagination params and keep returning page 1
      if (pages > 1 && allBookings.length === prevCount) break;

      // Follow explicit pagination cursors returned by the API
      const nextCursor = res?.next_cursor ?? res?.next ?? res?.next_page;
      if (nextCursor !== undefined && nextCursor !== null && nextCursor !== "" && nextCursor !== false) {
        const key = String(nextCursor);
        if (seenCursors.has(key)) break;
        seenCursors.add(key);
        if (res?.next_cursor !== undefined) query = `cursor=${encodeURIComponent(key)}`;
        else if (res?.next_page !== undefined) query = `page=${encodeURIComponent(key)}`;
        else query = `after=${encodeURIComponent(key)}`;
        if (list.length === 0) break;
        continue;
      }
      const totalPages = Number(res?.total_pages ?? res?.pages ?? 0);
      const currentPage = Number(res?.page ?? pages);
      if (totalPages > 1 && Number.isFinite(currentPage) && currentPage < totalPages) {
        const nextPage = currentPage + 1;
        const pageKey = `page:${nextPage}`;
        if (seenCursors.has(pageKey)) break;
        seenCursors.add(pageKey);
        query = `page=${nextPage}`;
        continue;
      }
      if (res?.has_more && Number.isFinite(Number(res?.page))) {
        const nextPage = Number(res.page) + 1;
        const pageKey = `page:${nextPage}`;
        if (seenCursors.has(pageKey)) break;
        seenCursors.add(pageKey);
        query = `page=${nextPage}`;
        continue;
      }
      if (res?.total && allBookings.length < Number(res.total) && list.length > 0) {
        query = `offset=${allBookings.length}`;
        continue;
      }
      break;
    }

    if (pages > 1 && this._lastBookingsTotal !== allBookings.length) {
      this._lastBookingsTotal = allBookings.length;
      this._log("info", "bookings", `Loaded ${allBookings.length} bookings across ${pages} pages.`);
    }
    this.store.applyBookingsSnapshot({ bookings: allBookings });
  }

  /**
   * Safety net: if a waiting guest was assigned a clean, free room and 4+ hotel minutes later
   * GET /rooms STILL shows the room unoccupied, the hotel rejected that room (too small / wrong floor).
   * Add it to rejectedRooms and bump minimum requirements so the next tick assigns a bigger / floor-1 room!
   */
  _detectRejectedAssignments() {
    const now = this.store.hotelMinutes;
    if (now === null) return;
    for (const b of Object.values(this.store.bookings)) {
      if (!b.waiting || b.inHouse || b.cancelled || b.checkedOut) continue;

      // Stop retrying / warning spam after guest's 30-min patience expires (+ 2m grace)
      if (b.arrivedAtMinutes !== null && now - b.arrivedAtMinutes >= this.config.guestWaitLimitMinutes + 2) {
        b.waiting = false;
        b.status = "walked_out";
        this._log("warn", "assign", `Guest ${b.guest} (${b.booking_id}) waited over ${this.config.guestWaitLimitMinutes}m and likely left; stopping retries.`);
        continue;
      }

      if (!b.room || !b.assignedByAgent || b.assignedAtMinutes === null) continue;
      if (now - b.assignedAtMinutes < 4) continue;

      const r = this.store.rooms[b.room];
      if (!r || !r.clean || (r.occupied_by && r.occupied_by !== b.booking_id)) continue;

      b.rejectedRooms = Array.isArray(b.rejectedRooms) ? b.rejectedRooms : [];
      if (!b.rejectedRooms.includes(b.room)) {
        b.rejectedRooms.push(b.room);
        this._log(
          "warn",
          "assign",
          `Room ${b.room} (${r.type}, floor ${r.floor}) did not seat waiting guest ${b.guest} (${b.booking_id}) — marking rejected & promoting room size/floor.`
        );
        // Bump minimum room rank if a single/double was rejected!
        if (b.constraints && r.rank < 3 && b.roomTypeKnown === false) {
          b.constraints.minRoomRank = Math.max(b.constraints.minRoomRank || 1, r.rank + 1);
        }
        // If floor > 1 was rejected for unknown profile, also try floor 1!
        if (b.constraints && r.floor > 1 && b.profileKnown === false) {
          b.constraints.preferredFloors = [1, ...(b.constraints.preferredFloors || [])];
        }
      }
      b.assignedAtMinutes = null;
    }
  }

  async _enrichNewBookingComments() {
    const all = Object.values(this.store.bookings);
    for (const b of all) {
      if (b.cancelled || b.checkedOut || !b.comment) continue;
      const key = `${b.booking_id}:${b.comment}`;
      if (this._aiEnrichedBookings.has(key)) continue;
      this._aiEnrichedBookings.add(key);
      if (b.constraints) {
        b.constraints = await enrichConstraintsWithAi(this.config.ai, b, b.constraints, all);
        this.store.scheduleSave();
      }
    }
  }

  async _processPendingNotices() {
    for (const notice of this.store.notices) {
      if (notice.parsed) continue;
      const parsed = this.config.ai.enabled
        ? await parseNoticeWithAi(this.config.ai, notice.text, this.store.hotelMinutes)
        : parseNotice(notice.text, this.store.hotelMinutes);
      notice.parsed = parsed;
      this.store.scheduleSave();

      this._log(
        "notice",
        "notice",
        `Parsed notice (${parsed.confidence} confidence, deadline: ${parsed.deadlineFormatted || "none"}): ${parsed.actions.length} suggested action(s).`
      );

      if (
        this.store.rules.noticeAutoApply &&
        parsed.confidence === "high" &&
        parsed.actions.length > 0 &&
        !this.paused
      ) {
        await this.applyNoticePlan(notice.id);
      }
    }
  }

  async applyNoticePlan(noticeId, customActions = null) {
    const notice = this.store.notices.find((n) => n.id === noticeId);
    if (!notice) throw new Error(`Notice ${noticeId} not found`);
    // Idempotency guard: prevent double-click / duplicate execution
    if (notice.applied && !Array.isArray(customActions)) {
      return { notice, appliedDescriptions: notice.appliedActions || [], alreadyApplied: true };
    }

    const actions = Array.isArray(customActions) ? customActions : notice.parsed?.actions || [];
    const deadline = notice.parsed?.deadlineMinutes ?? null;
    const appliedDescriptions = [];

    for (const action of actions) {
      const desc = this._applySingleRuleAction(action, deadline);
      if (desc) appliedDescriptions.push(desc);
    }

    notice.applied = true;
    notice.appliedAt = new Date().toISOString();
    notice.appliedActions = appliedDescriptions;
    this.store.saveNow();

    this._log("action", "notice", `Applied notice plan (${noticeId}): ${appliedDescriptions.join("; ") || "acknowledged"}`);

    // Immediately trigger reassignment/repair/clean cycle if running (skip if a tick is already mid-flight!)
    if (this.store.dayStatus === "running" && !this._ticking) {
      this._ticking = true;
      try {
        await this._processAssignments();
        try {
          const roomsRes = await this.api.getRooms();
          this.store.applyRoomsSnapshot(roomsRes);
        } catch {
          // next tick will refresh
        }
        await this._processRepairs();
        await this._processCleaning();
      } finally {
        this._ticking = false;
        // Guarantee polling loop keeps running even if a scheduled tick collided with this lock!
        if (this.running && !this._timer) this._scheduleNext(this.config.pollIntervalMs);
      }
    } else if (this.running && !this._timer && !this._ticking) {
      this._scheduleNext(this.config.pollIntervalMs);
    }
    this.emitUpdate();
    return { notice, appliedDescriptions };
  }

  _applySingleRuleAction(action, defaultUntilMinutes = null) {
    const until = action.untilMinutes ?? null;
    switch (action.type) {
      case "evacuate_and_block_floors":
      case "block_floors": {
        const evacuate = action.type === "evacuate_and_block_floors";
        for (const f of action.floors || []) {
          this.store.rules.blockedFloors[String(f)] = {
            reason: action.reason || action.description || `Floor ${f} blocked`,
            untilMinutes: until,
            evacuate,
            noCleaners: Boolean(action.noCleaners),
          };
        }
        return `${evacuate ? "Blocked & marked evacuate" : "Blocked"} floor(s) ${(action.floors || []).join(", ")}`;
      }
      case "evacuate_and_block_rooms":
      case "block_rooms": {
        const evacuate = action.type === "evacuate_and_block_rooms";
        for (const r of action.rooms || []) {
          const id = normalizeRoomId(r);
          if (!id || !ROOM_BY_ID[id]) continue;
          this.store.rules.blockedRooms[id] = {
            reason: action.reason || action.description || `Room ${id} blocked`,
            untilMinutes: until,
            evacuate,
            noCleaners: Boolean(action.noCleaners),
          };
        }
        return `${evacuate ? "Blocked & marked evacuate" : "Blocked"} room(s) ${(action.rooms || []).join(", ")}`;
      }
      case "unblock_floors": {
        for (const f of action.floors || []) {
          delete this.store.rules.blockedFloors[String(f)];
        }
        return `Unblocked floor(s) ${(action.floors || []).join(", ")}`;
      }
      case "unblock_rooms": {
        for (const r of action.rooms || []) {
          delete this.store.rules.blockedRooms[normalizeRoomId(r)];
        }
        return `Unblocked room(s) ${(action.rooms || []).join(", ")}`;
      }
      case "hold_rooms": {
        for (const r of action.rooms || []) {
          const id = normalizeRoomId(r);
          if (!id || !ROOM_BY_ID[id]) continue;
          this.store.rules.heldRooms[id] = {
            reason: action.reason || "Held per notice",
            untilMinutes: until ?? defaultUntilMinutes,
          };
        }
        return `Held room(s) ${(action.rooms || []).join(", ")}`;
      }
      case "unhold_rooms": {
        for (const r of action.rooms || []) {
          delete this.store.rules.heldRooms[normalizeRoomId(r)];
        }
        return `Released hold on room(s) ${(action.rooms || []).join(", ")}`;
      }
      case "hold_quota": {
        this.store.rules.holdQuotas.push({
          id: `quota-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          count: Number(action.count || 1),
          roomType: action.roomType || "any",
          floors: Array.isArray(action.floors) ? action.floors : [],
          reason: action.description || "Held quota per notice",
          untilMinutes: until ?? defaultUntilMinutes,
        });
        return `Held quota: ${action.count} ${action.roomType || "any"} room(s)`;
      }
      case "set_max_cleaners": {
        this.store.rules.maxCleanersOverride = {
          value: Math.max(0, Number(action.value ?? 1)),
          untilMinutes: until,
          reason: action.description || "Cleaner limit updated",
        };
        return `Cleaner limit set to ${this.store.rules.maxCleanersOverride.value}`;
      }
      case "set_max_repairers": {
        this.store.rules.maxRepairersOverride = {
          value: Math.max(0, Number(action.value ?? 0)),
          untilMinutes: until,
          reason: action.description || "Repair limit updated",
        };
        return `Repair limit set to ${this.store.rules.maxRepairersOverride.value}`;
      }
      case "elevator_outage": {
        this.store.rules.elevatorOutage = {
          active: true,
          blockNewAssignmentsAboveFloor: Number(action.blockNewAssignmentsAboveFloor ?? 1),
          untilMinutes: until,
          reason: action.description || "Elevator outage",
        };
        return `Elevator outage active (new guests max floor ${this.store.rules.elevatorOutage.blockNewAssignmentsAboveFloor})`;
      }
      case "clear_elevator_outage": {
        this.store.rules.elevatorOutage = null;
        return "Cleared elevator outage";
      }
      case "mark_noisy_floors": {
        for (const f of action.floors || []) {
          this.store.rules.noisyFloors[String(f)] = {
            reason: action.description || "Noisy floor",
            untilMinutes: until,
          };
        }
        return `Marked noisy floor(s) ${(action.floors || []).join(", ")}`;
      }
      case "priority_clean": {
        for (const r of action.rooms || []) {
          const id = normalizeRoomId(r);
          if (id && this.store.rooms[id]) {
            this.store.rooms[id].priorityClean = true;
            if (!this.store.rooms[id].clean && this.store.rooms[id].dirtySince === null) {
              this.store.rooms[id].dirtySince = this.store.hotelMinutes ?? 0;
            }
          }
        }
        return `Prioritized cleaning for room(s) ${(action.rooms || []).join(", ")}`;
      }
      case "priority_repair": {
        for (const r of action.rooms || []) {
          const id = normalizeRoomId(r);
          if (id && this.store.rooms[id]) {
            this.store.markRepairRequested(id, {
              reason: action.description || "Priority repair per notice",
              urgency: "normal",
            });
            this.store.rooms[id].priorityRepair = true;
          }
        }
        return `Prioritized repair for room(s) ${(action.rooms || []).join(", ")}`;
      }
      case "move_booking": {
        // Queue handled separately via manual assign
        if (action.bookingId && action.room) {
          this.manualAssign(action.bookingId, action.room).catch((err) => {
            this._log("error", "notice", `Failed move_booking ${action.bookingId} -> ${action.room}: ${err.message}`);
          });
          return `Triggered move ${action.bookingId} -> ${action.room}`;
        }
        return null;
      }
      default:
        return null;
    }
  }

  dismissNotice(noticeId) {
    const notice = this.store.notices.find((n) => n.id === noticeId);
    if (!notice) throw new Error(`Notice ${noticeId} not found`);
    notice.dismissed = true;
    this.store.saveNow();
    this.emitUpdate();
    return notice;
  }

  async _processMessages() {
    const pending = Object.values(this.store.messages).filter((m) => !m.replied && !m.inFlight);
    if (pending.length === 0) return;

    // Pre-analyze so SAFETY messages are replied to FIRST!
    const enriched = [];
    for (const msg of pending) {
      const booking = msg.booking_id ? this.store.bookings[msg.booking_id] : null;
      if (!msg.analysis) {
        msg.analysis = this.config.ai.enabled
          ? await analyzeMessageWithAi(this.config.ai, msg, booking, this.store.hotelMinutes)
          : analyzeMessageDeterministic(msg, booking, this.store.hotelMinutes);
      }
      enriched.push({ msg, booking, analysis: msg.analysis });
    }

    // Sort: safety first, then refund, then oldest message
    enriched.sort((a, b) => {
      const aSafety = a.analysis.topics.includes("safety") ? 0 : 1;
      const bSafety = b.analysis.topics.includes("safety") ? 0 : 1;
      if (aSafety !== bSafety) return aSafety - bSafety;
      return (a.msg.receivedMinutes ?? 0) - (b.msg.receivedMinutes ?? 0);
    });

    for (const { msg, booking, analysis } of enriched) {
      // Side effect 1: Late arrival / early check-in updates expected arrival
      if (booking && !booking.inHouse && !booking.cancelled && !booking.checkedOut) {
        if (analysis.topics.includes("late_arrival") && analysis.expectedArrivalMinutes !== null) {
          booking.expected_arrival_minutes = analysis.expectedArrivalMinutes;
        }
        if (analysis.topics.includes("early_checkin") && analysis.requestedEarlyMinutes !== null) {
          const cur = booking.expected_arrival_minutes ?? booking.arrival_minutes ?? 9999;
          if (analysis.requestedEarlyMinutes < cur) {
            booking.expected_arrival_minutes = analysis.requestedEarlyMinutes;
          }
        }
      }

      // Side effect 2: Register repair request IMMEDIATELY (even if reply fails!)
      if (analysis.needsRepair) {
        const targetRoom =
          analysis.repairRoom ||
          (booking?.room ? normalizeRoomId(booking.room) : null) ||
          Object.values(this.store.rooms).find((r) => r.occupied_by && r.occupied_by === msg.booking_id)?.room ||
          null;

        if (targetRoom && this.store.rooms[targetRoom]) {
          const isDanger =
            analysis.topics.includes("safety") &&
            /\b(?:gas|fire|smoke|burning\s+smell|sparks?|live\s+wire|exposed\s+wire|flood|broken\s+glass|shattered|won'?t\s+lock|broken\s+lock|ceiling|mould|mold)\b/i.test(
              msg.text
            );
          this.store.markRepairRequested(targetRoom, {
            reason: analysis.repairReason,
            urgency: analysis.repairUrgency,
            requestedAt: msg.receivedMinutes,
            hazard: isDanger,
          });
          this._log(
            isDanger ? "warn" : "info",
            "repair",
            `Queued ${analysis.repairUrgency} repair for room ${targetRoom} (from msg ${msg.message_id}): ${analysis.repairReason}`
          );
        } else {
          this._log("warn", "repair", `Message ${msg.message_id} reports broken item but no room is linked yet: "${msg.text}"`);
        }
      }

      // Check retry cooldown so transient timeouts never spam the API
      const retryAfter = this._msgRetryAfterMs.get(msg.message_id) || 0;
      if (Date.now() < retryAfter) continue;

      // Send reply (guarded against duplicate send & refund promises!)
      const payload = {
        message_id: msg.message_id,
        text: scrubRefundPromise(analysis.text),
        topics: analysis.topics.filter((t) => VALID_TOPICS.includes(t)),
        escalate: Boolean(analysis.topics.includes("safety") || analysis.topics.includes("refund")),
      };

      msg.inFlight = true;
      try {
        await this.api.replyMessage(payload);
        msg.replied = true;
        msg.replyPayload = payload;
        msg.repliedAt = this.store.hotelMinutes !== null ? formatHotelMinutes(this.store.hotelMinutes) : new Date().toISOString();
        msg.replyError = null;
        this._msgRetryAfterMs.delete(msg.message_id);
        this.store.metrics.repliesSent += 1;
        if (payload.escalate) this.store.metrics.escalationsSent += 1;
        this._log(
          "action",
          "message",
          `Replied to ${msg.message_id} [${payload.topics.join(", ")}${payload.escalate ? ", ESCALATED" : ""}]`
        );
      } catch (err) {
        if (err.isAlreadyReplied) {
          msg.replied = true;
          msg.replyPayload = payload;
          msg.repliedAt = this.store.hotelMinutes !== null ? formatHotelMinutes(this.store.hotelMinutes) : new Date().toISOString();
          msg.replyError = null;
          this._msgRetryAfterMs.delete(msg.message_id);
          this._log("info", "message", `Confirmed ${msg.message_id} was already replied on server; stopping retries.`);
        } else {
          msg.replyError = err.message;
          // Back off 5s on transient errors/timeouts before checking again
          this._msgRetryAfterMs.set(msg.message_id, Date.now() + 5000);
          this._log("error", "message", `Failed to reply to ${msg.message_id}: ${err.message}`);
        }
      } finally {
        msg.inFlight = false;
        this.store.scheduleSave();
      }
    }
  }

  async _processAssignments() {
    const plan = computeRoomAssignments(this.store, this.config);

    for (const w of plan.warnings) {
      this._log("warn", "assign", w);
    }

    for (const action of plan.actions) {
      try {
        // Double-check live safety invariants right before calling API
        const target = this.store.rooms[action.room];
        if (!target || !target.clean || (target.occupied_by && target.occupied_by !== action.booking_id)) {
          continue;
        }
        await this.api.assignRoom(action.booking_id, action.room);
        this.store.markAssigned(action.booking_id, action.room, { isMove: action.isMove });
        this._log("action", "assign", `${action.booking_id} (${action.guest}) -> Room ${action.room} (${action.reason})`);

        // Reflect immediately for subsequent actions in the same batch
        if (action.isEvac && action.fromRoom && this.store.rooms[action.fromRoom]) {
          this.store.rooms[action.fromRoom].occupied_by = null;
          this.store.rooms[action.fromRoom].clean = false;
          this.store.rooms[action.fromRoom].dirtySince = this.store.hotelMinutes ?? 0;
          target.occupied_by = action.booking_id;
          if (this.store.bookings[action.booking_id]) {
            this.store.bookings[action.booking_id].room = action.room;
            this.store.bookings[action.booking_id].inHouse = true;
          }
        }
      } catch (err) {
        this._log("error", "assign", `Failed assigning ${action.booking_id} -> ${action.room}: ${err.message}`);
        if (/could not move|occupied|not available|not clean|dirty|taken/i.test(err.message || "")) {
          this.lastRoomsFetchMs = 0;
          const b = this.store.bookings[action.booking_id];
          if (b && !b.rejectedRooms?.includes(action.room)) {
            b.rejectedRooms = [...(b.rejectedRooms || []), action.room];
          }
        }
      }
    }
  }

  async _processRepairs() {
    const dispatches = planRepairDispatches(this.store, this.config);
    for (const d of dispatches) {
      try {
        await this.api.repairRoom(d.room);
        this.store.markRepairDispatched(d.room);
        this._log("action", "repair", `Dispatched repair person to room ${d.room} (${d.reason})`);
      } catch (err) {
        if (err.isAlreadyRepairing) {
          this.store.markRepairDispatched(d.room);
          this._log("info", "repair", `Confirmed repair already in progress in room ${d.room}.`);
        } else {
          this._log("error", "repair", `Failed dispatching repair to room ${d.room}: ${err.message}`);
        }
      }
    }
  }

  async _processCleaning() {
    const dispatches = planCleanDispatches(this.store, this.config);
    for (const d of dispatches) {
      const r = this.store.rooms[d.room];
      // Final hard check: NEVER send a cleaner into an occupied room!
      if (!r || r.occupied_by !== null || r.clean || r.cleaner_inside) continue;
      try {
        await this.api.cleanRoom(d.room);
        this.store.markCleanDispatched(d.room);
        this._log("action", "cleaning", `Dispatched cleaner to room ${d.room} (${d.reason})`);
      } catch (err) {
        if (err.isAlreadyCleaning) {
          this.store.markCleanDispatched(d.room);
          this._log("info", "cleaning", `Confirmed cleaner already inside room ${d.room}.`);
        } else {
          this._log("error", "cleaning", `Failed dispatching cleaner to room ${d.room}: ${err.message}`);
        }
      }
    }
  }

  _checkSlaWarnings() {
    const now = this.store.hotelMinutes;
    if (now === null) return;
    for (const r of Object.values(this.store.rooms)) {
      if (!r.clean && r.dirtySince !== null && !r.cleaner_inside && !r.cleaningDeadlineWarningLogged) {
        const remaining = r.dirtySince + this.config.cleanSlaMinutes - now;
        if (remaining <= 60) {
          r.cleaningDeadlineWarningLogged = true;
          this._log("warn", "sla", `Room ${r.room} cleaning SLA critical: ${Math.max(0, remaining)} min remaining!`);
        }
      }
    }
  }

  // --- Manual operator overrides (called by Express API / dashboard) ---

  async manualAssign(bookingId, roomId) {
    const normRoom = normalizeRoomId(roomId);
    if (!normRoom || !ROOM_BY_ID[normRoom]) throw new Error(`Invalid room: ${roomId}`);
    const b = this.store.bookings[bookingId];
    const isMove = Boolean(b?.inHouse && b.room && b.room !== normRoom);
    await this.api.assignRoom(bookingId, normRoom);
    this.store.markAssigned(bookingId, normRoom, { isMove });
    if (isMove && this.store.rooms[b.room]) {
      this.store.rooms[b.room].occupied_by = null;
      this.store.rooms[normRoom].occupied_by = bookingId;
    }
    this._log("action", "override", `Manual assign: ${bookingId} -> room ${normRoom}${isMove ? " (move)" : ""}`);
    this.emitUpdate();
    return { booking_id: bookingId, room: normRoom, isMove };
  }

  async manualClean(roomId, { force = false } = {}) {
    const normRoom = normalizeRoomId(roomId);
    const r = this.store.rooms[normRoom];
    if (!r) throw new Error(`Invalid room: ${roomId}`);
    if (r.occupied_by && !force) {
      throw new Error(`Refusing to send cleaner into occupied room ${normRoom} (guest ${r.occupied_by}).`);
    }
    await this.api.cleanRoom(normRoom);
    this.store.markCleanDispatched(normRoom);
    this._log("action", "override", `Manual clean dispatched to room ${normRoom}.`);
    this.emitUpdate();
    return { room: normRoom };
  }

  async manualRepair(roomId) {
    const normRoom = normalizeRoomId(roomId);
    if (!normRoom || !this.store.rooms[normRoom]) throw new Error(`Invalid room: ${roomId}`);
    await this.api.repairRoom(normRoom);
    this.store.markRepairRequested(normRoom, { reason: "Manual dispatch", urgency: "normal" });
    this.store.markRepairDispatched(normRoom);
    this._log("action", "override", `Manual repair dispatched to room ${normRoom}.`);
    this.emitUpdate();
    return { room: normRoom };
  }

  async manualReply({ message_id, text, topics, escalate }) {
    const msg = this.store.messages[message_id];
    const cleanTopics = Array.isArray(topics) ? topics.filter((t) => VALID_TOPICS.includes(t)) : ["question"];
    const payload = {
      message_id,
      text: scrubRefundPromise(String(text || "")),
      topics: cleanTopics.length > 0 ? cleanTopics : ["question"],
      escalate: Boolean(escalate),
    };
    await this.api.replyMessage(payload);
    if (msg) {
      msg.replied = true;
      msg.replyPayload = payload;
      msg.repliedAt = this.store.hotelMinutes !== null ? formatHotelMinutes(this.store.hotelMinutes) : new Date().toISOString();
      msg.replyError = null;
    }
    this.store.metrics.repliesSent += 1;
    if (payload.escalate) this.store.metrics.escalationsSent += 1;
    this.store.saveNow();
    this._log("action", "override", `Manual reply sent to ${message_id} [${payload.topics.join(", ")}${payload.escalate ? ", ESCALATED" : ""}]`);
    this.emitUpdate();
    return payload;
  }

  applyManualRule(ruleBody) {
    const desc = this._applySingleRuleAction(ruleBody, null);
    this.store.saveNow();
    this._log("action", "rule", `Operator rule applied: ${desc || JSON.stringify(ruleBody)}`);
    this.emitUpdate();
    if (this.store.dayStatus === "running" && !this.paused) {
      this._processAssignments().catch(() => {});
      this._processCleaning().catch(() => {});
      this._processRepairs().catch(() => {});
    }
    return { applied: desc, rules: this.store.rules };
  }

  updateRulesConfig(patch) {
    if (patch.noticeAutoApply !== undefined) {
      this.store.rules.noticeAutoApply = Boolean(patch.noticeAutoApply);
    }
    if (patch.maxCleaners !== undefined) {
      const val = Number(patch.maxCleaners);
      if (Number.isFinite(val)) {
        this.store.rules.maxCleanersOverride = {
          value: Math.max(0, Math.min(2, val)),
          untilMinutes: null,
          reason: "Manual operator setting",
        };
      }
    }
    if (patch.maxRepairers !== undefined) {
      const val = Number(patch.maxRepairers);
      if (Number.isFinite(val)) {
        this.store.rules.maxRepairersOverride = {
          value: Math.max(0, Math.min(1, val)),
          untilMinutes: null,
          reason: "Manual operator setting",
        };
      }
    }
    if (patch.clearElevatorOutage) {
      this.store.rules.elevatorOutage = null;
    }
    if (patch.clearAllRules) {
      this.store.rules.blockedFloors = {};
      this.store.rules.blockedRooms = {};
      this.store.rules.heldRooms = {};
      this.store.rules.holdQuotas = [];
      this.store.rules.noisyFloors = {};
      this.store.rules.elevatorOutage = null;
      this.store.rules.maxCleanersOverride = null;
      this.store.rules.maxRepairersOverride = null;
    }
    this.store.saveNow();
    this._log("info", "rule", `Updated operational rules: ${JSON.stringify(patch)}`);
    this.emitUpdate();
    return this.store.rules;
  }

  getSnapshot() {
    return this.store.getSnapshotForUi({
      running: this.running,
      paused: this.paused,
      connected: this.connected,
      lastError: this.lastError,
      lastTickAt: this.lastTickAt,
      apiBase: this.config.hotelApiBase,
      apiKeyConfigured: Boolean(this.config.hotelApiKey),
      aiEnabled: this.config.ai.enabled,
      aiProvider: this.config.ai.provider,
      apiStats: this.api.stats,
      pollIntervalMs: this.config.pollIntervalMs,
      maxRps: this.config.maxRps,
    });
  }

  emitUpdate() {
    this.emit("update", this.getSnapshot());
  }
}

function isStatusFinished(statusRes) {
  if (!statusRes || typeof statusRes !== "object") return false;
  if (statusRes.finished === true || statusRes.day_finished === true || statusRes.day_over === true || statusRes.done === true) {
    return true;
  }
  const s = String(statusRes.status || statusRes.state || "").toLowerCase();
  if (["finished", "completed", "ended", "closed", "done", "over"].includes(s)) return true;
  if (statusRes.running === false && statusRes.finished !== false) {
    return true;
  }
  return false;
}
