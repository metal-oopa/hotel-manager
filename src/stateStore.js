import fs from "node:fs";
import path from "node:path";
import { ALL_ROOMS, ROOM_BY_ID, normalizeRoomId, normalizeRoomType } from "./config.js";
import { parseBookingConstraints } from "./constraints.js";
import { formatHotelMinutes, parseHotelMinutes } from "./time.js";

export function createInitialRooms() {
  const map = {};
  for (const meta of ALL_ROOMS) {
    map[meta.room] = {
      ...meta,
      occupied_by: null,
      clean: true,
      cleaner_inside: false,
      // Local operational tracking
      dirtySince: null,
      cleaningDispatchedAt: null,
      cleaningExpectedFinishAt: null,
      cleaningCompletedCount: 0,
      cleaningDeadlineWarningLogged: false,
      repairNeeded: false,
      repairReason: null,
      repairUrgency: null, // "safety" | "normal"
      repairRequestedAt: null,
      repairDispatchedAt: null,
      repairExpectedFinishAt: null,
      repairInProgress: false,
      repairCompletedCount: 0,
      hazard: false,
      hazardReason: null,
      priorityClean: false,
      priorityRepair: false,
    };
  }
  return map;
}

export class HotelStateStore {
  constructor(config) {
    this.config = config;
    this.stateFile = config.stateFile;
    this.resetInMemory();
    this._saveTimer = null;
  }

  resetInMemory() {
    this.hotelTimeRaw = null;
    this.hotelMinutes = null;
    this.dayStatus = "standby"; // standby | running | finished
    this.lastEventId = 0; // opaque cursor returned by res.next (numeric or string)
    this.seenEventIds = new Set(); // deduplicates string event_ids like "E8", "E11", "E4"
    this.apiRoomsSynced = false;
    this.apiBookingsSynced = false;
    this.lastRoomsSyncAt = null;
    this.lastBookingsSyncAt = null;
    this.lastEventsSyncAt = null;

    this.rooms = createInitialRooms();
    this.bookings = {}; // booking_id -> normalized booking
    this.messages = {}; // message_id -> message record
    this.notices = [];  // [{ id, event_id, text, occurredAt, parsed, applied, dismissed, appliedAt, appliedActions }]
    this.events = [];   // recent raw events (max 500)
    this.activityLog = []; // structured engine/operator actions (max 300)

    this.rules = {
      blockedFloors: {}, // floor(str) -> { reason, untilMinutes, evacuate }
      blockedRooms: {},  // room(str) -> { reason, untilMinutes, evacuate }
      heldRooms: {},     // room(str) -> { reason, untilMinutes }
      holdQuotas: [],    // [{ id, count, roomType, floors, reason, untilMinutes }]
      noisyFloors: {},   // floor(str) -> { reason, untilMinutes }
      elevatorOutage: null, // { active, blockNewAssignmentsAboveFloor, untilMinutes, reason }
      maxCleanersOverride: null, // { value, untilMinutes, reason }
      maxRepairersOverride: null, // { value, untilMinutes, reason }
      noticeAutoApply: Boolean(this.config.noticeAutoApply),
    };

    this.metrics = {
      assignmentsSent: 0,
      movesPerformed: 0,
      cleansDispatched: 0,
      repairsDispatched: 0,
      repliesSent: 0,
      escalationsSent: 0,
      noticesReceived: 0,
      guestsArrived: 0,
      guestsCheckedOut: 0,
      guestsCancelled: 0,
    };
  }

  load() {
    try {
      if (!fs.existsSync(this.stateFile)) return false;
      const raw = fs.readFileSync(this.stateFile, "utf8");
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== "object") return false;

      // Only restore if schema matches
      if (saved.rooms && typeof saved.rooms === "object") {
        const baseRooms = createInitialRooms();
        for (const [id, r] of Object.entries(saved.rooms)) {
          if (baseRooms[id]) baseRooms[id] = { ...baseRooms[id], ...r };
        }
        this.rooms = baseRooms;
      }
      this.hotelTimeRaw = saved.hotelTimeRaw ?? null;
      this.hotelMinutes = saved.hotelMinutes ?? null;
      this.dayStatus = saved.dayStatus || "standby";
      this.lastEventId = saved.lastEventId ?? 0;
      this.seenEventIds = new Set(Array.isArray(saved.seenEventIds) ? saved.seenEventIds : []);
      this.bookings = saved.bookings || {};
      this.messages = saved.messages || {};
      this.notices = Array.isArray(saved.notices) ? saved.notices : [];
      this.events = Array.isArray(saved.events) ? saved.events.slice(-500) : [];
      this.activityLog = Array.isArray(saved.activityLog) ? saved.activityLog.slice(-300) : [];
      if (saved.rules) this.rules = { ...this.rules, ...saved.rules };
      if (saved.metrics) this.metrics = { ...this.metrics, ...saved.metrics };
      return true;
    } catch {
      return false;
    }
  }

  scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 350);
  }

  saveNow() {
    try {
      const dir = path.dirname(this.stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      const payload = {
        savedAt: new Date().toISOString(),
        hotelTimeRaw: this.hotelTimeRaw,
        hotelMinutes: this.hotelMinutes,
        dayStatus: this.dayStatus,
        lastEventId: this.lastEventId,
        seenEventIds: [...this.seenEventIds].slice(-1000),
        rooms: this.rooms,
        bookings: this.bookings,
        messages: this.messages,
        notices: this.notices,
        events: this.events.slice(-500),
        activityLog: this.activityLog.slice(-300),
        rules: this.rules,
        metrics: this.metrics,
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmp, this.stateFile);
    } catch {
      // Ignore transient disk write failures
    }
  }

  log(level, category, message, meta = null) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      hotelTime: this.hotelMinutes !== null ? formatHotelMinutes(this.hotelMinutes) : "--:--",
      level, // info | action | warn | error | notice
      category,
      message,
      meta,
    };
    this.activityLog.push(entry);
    if (this.activityLog.length > 300) {
      this.activityLog = this.activityLog.slice(-300);
    }
    this.scheduleSave();
    return entry;
  }

  updateHotelTime(raw) {
    if (raw === null || raw === undefined) return;
    this.hotelTimeRaw = raw;
    const mins = parseHotelMinutes(raw);
    if (mins !== null) {
      this.hotelMinutes = mins;
      this.expireTemporaryRules(mins);
    }
  }

  expireTemporaryRules(nowMinutes) {
    let changed = false;
    for (const [k, v] of Object.entries(this.rules.blockedFloors)) {
      if (v.untilMinutes !== null && v.untilMinutes !== undefined && nowMinutes >= v.untilMinutes) {
        delete this.rules.blockedFloors[k];
        this.log("info", "rule", `Floor ${k} block expired at ${formatHotelMinutes(nowMinutes)}.`);
        changed = true;
      }
    }
    for (const [k, v] of Object.entries(this.rules.blockedRooms)) {
      if (v.untilMinutes !== null && v.untilMinutes !== undefined && nowMinutes >= v.untilMinutes) {
        delete this.rules.blockedRooms[k];
        this.log("info", "rule", `Room ${k} block expired at ${formatHotelMinutes(nowMinutes)}.`);
        changed = true;
      }
    }
    for (const [k, v] of Object.entries(this.rules.heldRooms)) {
      if (v.untilMinutes !== null && v.untilMinutes !== undefined && nowMinutes >= v.untilMinutes) {
        delete this.rules.heldRooms[k];
        changed = true;
      }
    }
    for (const [k, v] of Object.entries(this.rules.noisyFloors)) {
      if (v.untilMinutes !== null && v.untilMinutes !== undefined && nowMinutes >= v.untilMinutes) {
        delete this.rules.noisyFloors[k];
        changed = true;
      }
    }
    const remainingQuotas = this.rules.holdQuotas.filter(
      (q) => q.untilMinutes === null || q.untilMinutes === undefined || nowMinutes < q.untilMinutes
    );
    if (remainingQuotas.length !== this.rules.holdQuotas.length) {
      this.rules.holdQuotas = remainingQuotas;
      changed = true;
    }
    if (this.rules.elevatorOutage?.untilMinutes != null && nowMinutes >= this.rules.elevatorOutage.untilMinutes) {
      this.rules.elevatorOutage = null;
      this.log("info", "rule", "Elevator outage restriction expired.");
      changed = true;
    }
    if (this.rules.maxCleanersOverride?.untilMinutes != null && nowMinutes >= this.rules.maxCleanersOverride.untilMinutes) {
      this.rules.maxCleanersOverride = null;
      this.log("info", "rule", "Cleaner staff limit restored to default.");
      changed = true;
    }
    if (this.rules.maxRepairersOverride?.untilMinutes != null && nowMinutes >= this.rules.maxRepairersOverride.untilMinutes) {
      this.rules.maxRepairersOverride = null;
      this.log("info", "rule", "Repair staff limit restored to default.");
      changed = true;
    }
    if (changed) this.scheduleSave();
  }

  getEffectiveMaxCleaners() {
    if (this.rules.maxCleanersOverride && Number.isFinite(this.rules.maxCleanersOverride.value)) {
      return Math.max(0, this.rules.maxCleanersOverride.value);
    }
    return this.config.maxCleaners;
  }

  getEffectiveMaxRepairers() {
    if (this.rules.maxRepairersOverride && Number.isFinite(this.rules.maxRepairersOverride.value)) {
      return Math.max(0, this.rules.maxRepairersOverride.value);
    }
    return this.config.maxRepairers;
  }

  isRoomBlocked(roomId) {
    const meta = ROOM_BY_ID[roomId];
    if (!meta) return true;
    if (this.rules.blockedRooms[roomId]) return true;
    if (this.rules.blockedFloors[String(meta.floor)]) return true;
    return false;
  }

  isRoomNoCleaners(roomId) {
    const meta = ROOM_BY_ID[roomId];
    if (!meta) return true;
    if (this.rules.blockedRooms[roomId]?.noCleaners) return true;
    if (this.rules.blockedFloors[String(meta.floor)]?.noCleaners) return true;
    return false;
  }

  isRoomEvacuate(roomId) {
    const meta = ROOM_BY_ID[roomId];
    if (!meta) return false;
    if (this.rules.blockedRooms[roomId]?.evacuate) return true;
    if (this.rules.blockedFloors[String(meta.floor)]?.evacuate) return true;
    if (this.rooms[roomId]?.hazard) return false; // hazard prompts alert, only block/evacuate forces move unless rule says so
    return false;
  }

  isRoomNoisy(roomId) {
    const meta = ROOM_BY_ID[roomId];
    if (!meta) return false;
    return Boolean(this.rules.noisyFloors[String(meta.floor)]);
  }

  isRoomHeld(roomId) {
    return Boolean(this.rules.heldRooms[roomId]);
  }

  applyRoomsSnapshot(data) {
    const list = Array.isArray(data) ? data : data?.rooms || [];
    const now = this.hotelMinutes;
    this.apiRoomsSynced = true;
    this.lastRoomsSyncAt = new Date().toISOString();

    for (const raw of list) {
      const id = normalizeRoomId(raw.room);
      if (!id || !this.rooms[id]) continue;
      const room = this.rooms[id];

      const wasClean = room.clean;
      const wasOccupiedBy = room.occupied_by;

      room.occupied_by = raw.occupied_by || null;
      room.clean = Boolean(raw.clean);
      room.cleaner_inside = Boolean(raw.cleaner_inside);

      // Update booking occupancy linkage from real-time /rooms truth
      if (room.occupied_by && this.bookings[room.occupied_by]) {
        const b = this.bookings[room.occupied_by];
        b.room = id;
        b.status = "checked_in";
        b.inHouse = true;
        b.wasInHouse = true;
        b.waiting = false;
      } else if (wasOccupiedBy && !room.occupied_by && this.bookings[wasOccupiedBy]) {
        // Guest left this room (if they weren't moved to another occupied room)
        const stillInAnotherRoom = Object.values(this.rooms).some((r) => r.occupied_by === wasOccupiedBy);
        if (!stillInAnotherRoom && this.bookings[wasOccupiedBy].room === id) {
          this.bookings[wasOccupiedBy].inHouse = false;
          this.bookings[wasOccupiedBy].wasInHouse = true;
        }
      }

      // Sync dirty timer
      if (!room.clean && wasClean && room.dirtySince === null) {
        room.dirtySince = now ?? 0;
      }
      if (room.clean) {
        room.dirtySince = null;
        room.cleaningDispatchedAt = null;
        room.cleaningExpectedFinishAt = null;
        room.priorityClean = false;
        room.cleaningDeadlineWarningLogged = false;
      } else if (room.cleaner_inside) {
        if (room.cleaningDispatchedAt === null) {
          room.cleaningDispatchedAt = now ?? 0;
        }
      } else if (
        room.cleaningDispatchedAt !== null &&
        now !== null &&
        now - room.cleaningDispatchedAt > this.config.cleanDurationMinutes + 20
      ) {
        // Guard against stale cleaning flag if event was missed
        room.cleaningDispatchedAt = null;
        room.cleaningExpectedFinishAt = null;
      }

      // Timeout guard for repairInProgress if repair.finished event was missed
      if (
        room.repairInProgress &&
        room.repairDispatchedAt !== null &&
        now !== null &&
        now - room.repairDispatchedAt > this.config.repairDurationMinutes + 25
      ) {
        room.repairInProgress = false;
        room.repairDispatchedAt = null;
        room.repairExpectedFinishAt = null;
      }
    }

    this.scheduleSave();
  }

  /**
   * Reconcile the hourly (potentially stale!) GET /bookings report carefully.
   * Never lets stale data undo cancellations, check-ins, check-outs, our own POST /assigns,
   * or newer booking.changed event fields.
   */
  applyBookingsSnapshot(data) {
    const list = Array.isArray(data) ? data : data?.bookings || [];
    this.apiBookingsSynced = true;
    this.lastBookingsSyncAt = new Date().toISOString();

    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const rawId = raw.booking_id ?? raw.id ?? raw.ref;
      if (!rawId) continue;
      const id = String(rawId);
      const existing = this.bookings[id];
      const commentVal = raw.comment ?? raw.notes ?? raw.request ?? raw.special_request;
      const typeVal = raw.room_type ?? raw.type;
      const guestVal = raw.guest ?? raw.name ?? raw.guest_name;
      const arrivalVal = raw.arrival_time ?? raw.arrival;
      const checkoutVal = raw.checkout_due ?? raw.checkout;

      if (!existing) {
        this.bookings[id] = this._normalizeBooking(
          {
            ...raw,
            booking_id: id,
            guest: guestVal,
            room_type: typeVal,
            comment: commentVal,
            arrival_time: arrivalVal,
            checkout_due: checkoutVal,
          },
          { fromSnapshot: true, profileKnown: true }
        );
      } else {
        // Only fill fields that were NOT modified by a fresher event!
        const protectedFields = existing.eventProtectedFields || {};
        if (!existing.cancelled && /cancel/i.test(String(raw.status || ""))) {
          existing.cancelled = true;
          existing.status = "cancelled";
          existing.waiting = false;
        }
        if (!existing.checkedOut && /check(ed)?_?out|departed|left/i.test(String(raw.status || ""))) {
          existing.checkedOut = true;
          existing.inHouse = false;
          existing.status = "checked_out";
          existing.waiting = false;
        }
        if (!existing.cancelled && !existing.checkedOut) {
          if (!protectedFields.guest && guestVal !== undefined) existing.guest = guestVal;
          if (!protectedFields.room_type && typeVal !== undefined) {
            existing.room_type = normalizeRoomType(typeVal);
            existing.roomTypeKnown = true;
          }
          if (!protectedFields.children && raw.children !== undefined) existing.children = Number(raw.children || 0);
          if (!protectedFields.step_free && raw.step_free !== undefined) existing.step_free = Boolean(raw.step_free);
          if (!protectedFields.nights && raw.nights !== undefined) existing.nights = Number(raw.nights || 1);
          if (!protectedFields.comment && commentVal !== undefined) existing.comment = String(commentVal || "");
          if (!protectedFields.arrival_time && arrivalVal !== undefined) {
            existing.arrival_time = arrivalVal;
            existing.arrival_minutes = parseHotelMinutes(arrivalVal);
          }
          if (!protectedFields.checkout_due && checkoutVal !== undefined) {
            existing.checkout_due = checkoutVal;
            existing.checkout_minutes = parseHotelMinutes(checkoutVal);
          }
          existing.profileKnown = true;
          // Only take snapshot room if we haven't assigned one locally AND guest isn't tracked in /rooms
          if (!protectedFields.room && !existing.room && raw.room !== undefined && raw.room !== null) {
            existing.room = normalizeRoomId(raw.room);
          }
          // If snapshot says guest is checked_in / in_house and we didn't mark checkedOut
          if (
            !existing.inHouse &&
            /^(checked_in|in_house|staying|occupied)$/i.test(String(raw.status || ""))
          ) {
            existing.inHouse = true;
            existing.wasInHouse = true;
            existing.status = "checked_in";
            existing.waiting = false;
          }
        }
      }
    }

    this.recomputeAllConstraints();
    this.scheduleSave();
  }

  _normalizeBooking(raw, { profileKnown = false } = {}) {
    const statusRaw = String(raw.status || "confirmed").toLowerCase();
    const cancelled = /cancel/.test(statusRaw);
    const checkedOut = /check(ed)?_?out|departed|left/.test(statusRaw);
    const inHouse = /check(ed)?_?in|in_house|staying|occupied/.test(statusRaw);
    const arrivalTime = raw.arrival_time ?? raw.arrival ?? null;
    const checkoutDue = raw.checkout_due ?? raw.checkout ?? null;
    const hasExplicitType = raw.room_type !== undefined && raw.room_type !== null && raw.room_type !== "";

    const booking = {
      booking_id: String(raw.booking_id),
      guest: raw.guest || raw.name || "Guest",
      room_type: hasExplicitType ? normalizeRoomType(raw.room_type) : "single",
      roomTypeKnown: Boolean(hasExplicitType && (profileKnown || true)),
      profileKnown: Boolean(profileKnown),
      children: Number(raw.children || 0),
      step_free: Boolean(raw.step_free),
      nights: Number(raw.nights || 1),
      status: statusRaw,
      room: raw.room !== undefined && raw.room !== null ? normalizeRoomId(raw.room) : null,
      comment: String(raw.comment || ""),
      arrival_time: arrivalTime,
      arrival_minutes: parseHotelMinutes(arrivalTime),
      expected_arrival_minutes: null, // updated from late_arrival/early_checkin messages
      checkout_due: checkoutDue,
      checkout_minutes: parseHotelMinutes(checkoutDue),
      cancelled,
      checkedOut,
      inHouse,
      wasInHouse: inHouse || checkedOut,
      arrivedAtMinutes: null,
      waiting: false,
      assignedByAgent: false,
      assignedAtMinutes: null,
      rejectedRooms: [],
      eventProtectedFields: {},
      eventFieldTimes: {},
      constraints: null,
    };
    if (!hasExplicitType) booking.roomTypeKnown = false;
    return booking;
  }

  recomputeAllConstraints() {
    const all = Object.values(this.bookings);
    for (const b of all) {
      if (!b.cancelled && !b.checkedOut) {
        const prevAiNotes = (b.constraints?.notes || []).filter((n) => n.startsWith("AI:"));
        b.constraints = parseBookingConstraints(b, all);
        if (prevAiNotes.length > 0) {
          b.constraints.notes = [...new Set([...b.constraints.notes, ...prevAiNotes])];
        }
      }
    }
  }

  applyEvent(ev) {
    if (!ev) return { handled: false, kind: null };
    const evIdStr = ev.event_id !== undefined && ev.event_id !== null ? String(ev.event_id) : null;
    if (evIdStr) {
      if (this.seenEventIds.has(evIdStr)) {
        return { handled: false, kind: "duplicate" };
      }
      this.seenEventIds.add(evIdStr);
      // Only treat purely numeric event_ids as cursor fallback
      if (/^\d+$/.test(evIdStr)) {
        const num = Number(evIdStr);
        if (typeof this.lastEventId === "number" && num > this.lastEventId) {
          this.lastEventId = num;
        }
      }
    }

    this.lastEventsSyncAt = new Date().toISOString();
    this.events.push(ev);
    if (this.events.length > 500) this.events = this.events.slice(-500);

    const occurredMinutes = parseHotelMinutes(ev.occurred_at) ?? this.hotelMinutes;
    const data = ev.data || {};
    const type = String(ev.type || "");
    let result = { handled: true, kind: type, event: ev };

    switch (type) {
      case "booking.created": {
        const bId = String(data.booking_id || data.booking?.booking_id || "");
        if (!bId) break;
        const payload = data.booking ? { ...data.booking, booking_id: bId } : data;
        const existing = this.bookings[bId];
        if (!existing) {
          const b = this._normalizeBooking(payload, { profileKnown: true });
          for (const k of ["guest", "room_type", "children", "step_free", "nights", "comment", "arrival_time", "checkout_due", "room"]) {
            if (payload[k] !== undefined && payload[k] !== null) {
              b.eventProtectedFields[k] = true;
              b.eventFieldTimes[k] = occurredMinutes ?? 0;
            }
          }
          this.bookings[bId] = b;
        } else {
          // Out-of-order booking.created MUST NEVER undo cancelled/checkedOut/inHouse/waiting or newer fields!
          if (payload.guest !== undefined && !existing.eventProtectedFields.guest) existing.guest = payload.guest;
          if (payload.room_type !== undefined && !existing.eventProtectedFields.room_type) {
            existing.room_type = normalizeRoomType(payload.room_type);
            existing.roomTypeKnown = true;
          }
          if (payload.children !== undefined && !existing.eventProtectedFields.children) existing.children = Number(payload.children || 0);
          if (payload.step_free !== undefined && !existing.eventProtectedFields.step_free) existing.step_free = Boolean(payload.step_free);
          if (payload.nights !== undefined && !existing.eventProtectedFields.nights) existing.nights = Number(payload.nights || 1);
          if (payload.comment !== undefined && !existing.eventProtectedFields.comment) existing.comment = String(payload.comment || "");
          if (payload.arrival_time !== undefined && !existing.eventProtectedFields.arrival_time) {
            existing.arrival_time = payload.arrival_time;
            existing.arrival_minutes = parseHotelMinutes(payload.arrival_time);
          }
          existing.profileKnown = true;
          for (const k of ["guest", "room_type", "children", "step_free", "nights", "comment", "arrival_time"]) {
            if (payload[k] !== undefined && payload[k] !== null && !existing.eventProtectedFields[k]) {
              existing.eventProtectedFields[k] = true;
              existing.eventFieldTimes[k] = occurredMinutes ?? 0;
            }
          }
        }
        this.recomputeAllConstraints();
        const cur = this.bookings[bId];
        this.log("info", "booking", `New booking ${bId} for ${cur.guest} (${cur.room_type}${cur.step_free ? ", step-free" : ""})${cur.comment ? ` — "${cur.comment}"` : ""}${cur.cancelled ? " [already cancelled]" : ""}`);
        result.bookingId = bId;
        break;
      }

      case "booking.changed": {
        const bId = String(data.booking_id || "");
        if (!bId) break;
        if (!this.bookings[bId]) {
          this.bookings[bId] = this._normalizeBooking({ booking_id: bId }, { profileKnown: false });
          result.needsBookingsRefresh = true;
        }
        const b = this.bookings[bId];
        const changes =
          data.changes && typeof data.changes === "object"
            ? data.changes
            : data.field
              ? { [data.field]: data.value }
              : Object.fromEntries(Object.entries(data).filter(([k]) => k !== "booking_id"));

        b.eventFieldTimes = b.eventFieldTimes || {};
        for (const [k, v] of Object.entries(changes)) {
          const prevT = b.eventFieldTimes[k];
          if (prevT !== undefined && occurredMinutes !== null && occurredMinutes < prevT) continue;
          if (k === "room_type") {
            b.room_type = normalizeRoomType(v);
            b.roomTypeKnown = true;
          } else if (k === "children") b.children = Number(v || 0);
          else if (k === "step_free") b.step_free = Boolean(v);
          else if (k === "nights") b.nights = Number(v || 1);
          else if (k === "comment") b.comment = String(v || "");
          else if (k === "guest") b.guest = String(v || b.guest);
          else if (k === "room") b.room = v !== null && v !== undefined ? normalizeRoomId(v) : null;
          else if (k === "arrival_time" || k === "arrival") {
            b.arrival_time = v;
            b.arrival_minutes = parseHotelMinutes(v);
            b.expected_arrival_minutes = null;
          } else if (k === "checkout_due" || k === "checkout") {
            b.checkout_due = v;
            b.checkout_minutes = parseHotelMinutes(v);
          } else if (k === "status") {
            b.status = String(v).toLowerCase();
            if (/cancel/.test(b.status)) b.cancelled = true;
            if (/check(ed)?_?out/.test(b.status)) {
              b.checkedOut = true;
              b.inHouse = false;
            }
          }
          b.eventProtectedFields[k] = true;
          b.eventFieldTimes[k] = occurredMinutes ?? 0;
        }
        this.recomputeAllConstraints();
        this.log("info", "booking", `Booking ${bId} (${b.guest}) changed: ${JSON.stringify(changes)}`);
        result.bookingId = bId;
        break;
      }

      case "booking.cancelled": {
        const bId = String(data.booking_id || "");
        if (bId) {
          if (!this.bookings[bId]) {
            this.bookings[bId] = this._normalizeBooking({ booking_id: bId, status: "cancelled" });
          }
          const b = this.bookings[bId];
          b.cancelled = true;
          b.status = "cancelled";
          b.waiting = false;
          b.inHouse = false;
          b.room = null;
          b.eventProtectedFields.status = true;
          b.eventProtectedFields.room = true;
          this.metrics.guestsCancelled += 1;
          this.log("info", "booking", `Booking ${bId} (${b.guest}) cancelled.`);
          result.bookingId = bId;
        }
        break;
      }

      case "guest.arrived": {
        const bId = String(data.booking_id || "");
        if (bId) {
          if (!this.bookings[bId]) {
            this.bookings[bId] = this._normalizeBooking({ booking_id: bId, status: "arrived" }, { profileKnown: false });
          }
          const b = this.bookings[bId];
          if (!b.profileKnown || !b.roomTypeKnown) {
            result.needsBookingsRefresh = true;
          }
          b.arrivedAtMinutes = occurredMinutes ?? this.hotelMinutes;
          b.waiting = !b.inHouse;
          b.status = b.inHouse ? "checked_in" : "arrived";
          if (data.room) {
            const roomId = normalizeRoomId(data.room);
            b.room = roomId;
            if (this.rooms[roomId]) {
              this.rooms[roomId].occupied_by = bId;
              b.inHouse = true;
              b.waiting = false;
              b.status = "checked_in";
            }
          }
          this.metrics.guestsArrived += 1;
          this.log("info", "arrival", `Guest ${b.guest} (${bId}${b.roomTypeKnown ? `, ${b.room_type}` : ", UNKNOWN profile!"}) arrived${b.room ? ` — room ${b.room}` : " (needs room!)"}.`);
          result.bookingId = bId;
        }
        break;
      }

      case "guest.checked_out": {
        const bId = String(data.booking_id || "");
        const roomId = normalizeRoomId(data.room);
        if (bId && this.bookings[bId]) {
          const b = this.bookings[bId];
          b.checkedOut = true;
          b.inHouse = false;
          b.waiting = false;
          b.status = "checked_out";
          b.eventProtectedFields.status = true;
        }
        if (roomId && this.rooms[roomId]) {
          const r = this.rooms[roomId];
          r.occupied_by = null;
          r.clean = false;
          r.dirtySince = occurredMinutes ?? this.hotelMinutes ?? 0;
          r.cleaningDeadlineWarningLogged = false;
        }
        this.metrics.guestsCheckedOut += 1;
        this.log("info", "checkout", `Booking ${bId || "?"} checked out of room ${roomId || "?"}. Room marked dirty.`);
        result.room = roomId;
        result.bookingId = bId;
        break;
      }

      case "message.received": {
        const mId = String(data.message_id || "");
        if (!mId) break;
        if (!this.messages[mId]) {
          this.messages[mId] = {
            message_id: mId,
            booking_id: data.booking_id ? String(data.booking_id) : null,
            text: String(data.text || ""),
            occurredAt: ev.occurred_at || formatHotelMinutes(occurredMinutes),
            receivedMinutes: occurredMinutes ?? this.hotelMinutes ?? 0,
            analysis: null,
            replied: false,
            replyPayload: null,
            repliedAt: null,
            replyError: null,
            inFlight: false,
          };
          this.log("info", "message", `Message ${mId} from booking ${data.booking_id || "?"}: "${data.text}"`);
          result.messageId = mId;
        }
        break;
      }

      case "cleaning.finished": {
        const roomId = normalizeRoomId(data.room);
        if (roomId && this.rooms[roomId]) {
          const r = this.rooms[roomId];
          r.clean = true;
          r.cleaner_inside = false;
          r.dirtySince = null;
          r.cleaningDispatchedAt = null;
          r.cleaningExpectedFinishAt = null;
          r.priorityClean = false;
          r.cleaningCompletedCount += 1;
          r.cleaningDeadlineWarningLogged = false;
          this.log("info", "cleaning", `Cleaning finished in room ${roomId}.`);
          result.room = roomId;
        }
        break;
      }

      case "repair.finished": {
        const roomId = normalizeRoomId(data.room);
        if (roomId && this.rooms[roomId]) {
          const r = this.rooms[roomId];
          r.repairInProgress = false;
          r.repairNeeded = false;
          r.repairReason = null;
          r.repairUrgency = null;
          r.repairRequestedAt = null;
          r.repairDispatchedAt = null;
          r.repairExpectedFinishAt = null;
          r.priorityRepair = false;
          r.hazard = false;
          r.hazardReason = null;
          r.repairCompletedCount += 1;
          this.log("info", "repair", `Repair finished in room ${roomId}.`);
          result.room = roomId;
        }
        break;
      }

      case "notice": {
        const text = String(data.text || ev.text || "").trim();
        const noticeId = `notice-${evIdStr || Date.now()}`;
        if (!this.notices.some((n) => n.id === noticeId)) {
          const notice = {
            id: noticeId,
            event_id: evIdStr,
            text,
            occurredAt: ev.occurred_at || formatHotelMinutes(occurredMinutes),
            receivedMinutes: occurredMinutes ?? this.hotelMinutes ?? 0,
            parsed: null,
            applied: false,
            dismissed: false,
            appliedAt: null,
            appliedActions: [],
          };
          this.notices.push(notice);
          this.metrics.noticesReceived += 1;
          this.log("notice", "notice", `URGENT NOTICE: ${text}`);
          result.noticeId = noticeId;
        }
        break;
      }

      default: {
        this.log("info", "event", `Event ${type}: ${JSON.stringify(data).slice(0, 140)}`);
      }
    }

    this.scheduleSave();
    return result;
  }

  markAssigned(bookingId, roomId, { isMove = false } = {}) {
    const b = this.bookings[bookingId];
    const normRoom = normalizeRoomId(roomId);
    if (b) {
      b.room = normRoom;
      b.assignedByAgent = true;
      b.assignedAtMinutes = this.hotelMinutes;
      b.eventProtectedFields.room = true;
      // Do NOT clear b.waiting optimistically! Wait until GET /rooms confirms occupied_by === bookingId
      // so rejected (too small / wrong floor) assignments are caught immediately.
    }
    this.metrics.assignmentsSent += 1;
    if (isMove) this.metrics.movesPerformed += 1;
    this.scheduleSave();
  }

  markCleanDispatched(roomId) {
    const r = this.rooms[roomId];
    if (!r) return;
    r.cleaner_inside = true;
    r.cleaningDispatchedAt = this.hotelMinutes ?? 0;
    r.cleaningExpectedFinishAt = (this.hotelMinutes ?? 0) + this.config.cleanDurationMinutes;
    this.metrics.cleansDispatched += 1;
    this.scheduleSave();
  }

  markRepairDispatched(roomId) {
    const r = this.rooms[roomId];
    if (!r) return;
    r.repairInProgress = true;
    r.repairDispatchedAt = this.hotelMinutes ?? 0;
    r.repairExpectedFinishAt = (this.hotelMinutes ?? 0) + this.config.repairDurationMinutes;
    this.metrics.repairsDispatched += 1;
    this.scheduleSave();
  }

  markRepairRequested(roomId, { reason, urgency = "normal", requestedAt = null, hazard = false } = {}) {
    const r = this.rooms[roomId];
    if (!r) return;
    // Keep earliest requestedAt so SLA urgency never gets pushed back!
    const ts = requestedAt ?? this.hotelMinutes ?? 0;
    if (!r.repairNeeded || r.repairRequestedAt === null || ts < r.repairRequestedAt) {
      r.repairRequestedAt = ts;
    }
    r.repairNeeded = true;
    r.repairReason = reason || r.repairReason || "Reported room defect";
    if (urgency === "safety" || !r.repairUrgency) r.repairUrgency = urgency;
    if (hazard) {
      r.hazard = true;
      r.hazardReason = reason || "Safety hazard reported";
    }
    this.scheduleSave();
  }

  getActiveCleanersCount() {
    return Object.values(this.rooms).filter((r) => r.cleaner_inside).length;
  }

  getActiveRepairersCount() {
    return Object.values(this.rooms).filter((r) => r.repairInProgress).length;
  }

  getSnapshotForUi(engineMeta = {}) {
    const now = this.hotelMinutes;
    const roomsList = Object.values(this.rooms).map((r) => {
      const occupant = r.occupied_by ? this.bookings[r.occupied_by] : null;
      const cleanRemaining =
        !r.clean && r.dirtySince !== null && now !== null
          ? r.dirtySince + this.config.cleanSlaMinutes - now
          : null;
      const repairRemaining =
        r.repairNeeded && !r.repairInProgress && r.repairRequestedAt !== null && now !== null
          ? r.repairRequestedAt + this.config.repairSlaMinutes - now
          : null;
      const meta = ROOM_BY_ID[r.room];
      return {
        ...r,
        occupantGuest: occupant?.guest || null,
        blocked: this.isRoomBlocked(r.room),
        blockReason:
          this.rules.blockedRooms[r.room]?.reason ||
          this.rules.blockedFloors[String(meta.floor)]?.reason ||
          null,
        held: this.isRoomHeld(r.room),
        holdReason: this.rules.heldRooms[r.room]?.reason || null,
        noisy: this.isRoomNoisy(r.room),
        cleanSlaRemainingMinutes: cleanRemaining,
        repairSlaRemainingMinutes: repairRemaining,
      };
    });

    const bookingsList = Object.values(this.bookings)
      .filter((b) => !b.checkedOut)
      .sort((a, b) => {
        if (a.cancelled !== b.cancelled) return a.cancelled ? 1 : -1;
        if (a.waiting !== b.waiting) return a.waiting ? -1 : 1;
        if (a.inHouse !== b.inHouse) return a.inHouse ? -1 : 1;
        const ta = a.expected_arrival_minutes ?? a.arrival_minutes ?? 9999;
        const tb = b.expected_arrival_minutes ?? b.arrival_minutes ?? 9999;
        return ta - tb;
      });

    const messagesList = Object.values(this.messages)
      .map((m) => {
        const slaLimit = m.analysis?.escalate && m.analysis?.topics?.includes("safety")
          ? this.config.safetyReplySlaMinutes
          : this.config.replySlaMinutes;
        const remaining = !m.replied && now !== null && m.receivedMinutes !== null
          ? m.receivedMinutes + slaLimit - now
          : null;
        return {
          ...m,
          guest: m.booking_id ? this.bookings[m.booking_id]?.guest || null : null,
          room: m.booking_id ? this.bookings[m.booking_id]?.room || null : null,
          slaLimitMinutes: slaLimit,
          slaRemainingMinutes: remaining,
        };
      })
      .sort((a, b) => {
        if (a.replied !== b.replied) return a.replied ? 1 : -1;
        return (b.receivedMinutes ?? 0) - (a.receivedMinutes ?? 0);
      });

    return {
      hotelTime: now !== null ? formatHotelMinutes(now) : "--:--",
      hotelTimeRaw: this.hotelTimeRaw,
      hotelMinutes: now,
      dayStatus: this.dayStatus,
      lastEventId: this.lastEventId,
      rooms: roomsList,
      bookings: bookingsList,
      messages: messagesList,
      notices: [...this.notices].reverse(),
      events: [...this.events].slice(-120).reverse(),
      activityLog: [...this.activityLog].slice(-100).reverse(),
      rules: this.rules,
      metrics: this.metrics,
      staff: {
        cleanersActive: this.getActiveCleanersCount(),
        cleanersMax: this.getEffectiveMaxCleaners(),
        repairersActive: this.getActiveRepairersCount(),
        repairersMax: this.getEffectiveMaxRepairers(),
      },
      engine: engineMeta,
    };
  }
}
