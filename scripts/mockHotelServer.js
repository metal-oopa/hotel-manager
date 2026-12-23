import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_ROOMS, ROOM_BY_ID, ROOM_TYPE_RANK } from "../src/config.js";
import { formatHotelMinutes } from "../src/time.js";

export function createMockHotelServer({
  apiKey = "mock-secret-key",
  startMinutes = 6 * 60,
  endMinutes = 22 * 60,
  tickMs = 200,
  minutesPerTick = 5,
  autoAdvance = true,
  enforceRateLimit = true,
} = {}) {
  const app = express();
  app.use(express.json());

  let hotelMinutes = startMinutes;
  let finished = false;
  let nextEventId = 1;
  const events = [];
  const requestTimestamps = [];

  // Rooms map
  const rooms = {};
  for (const m of ALL_ROOMS) {
    rooms[m.room] = {
      room: m.roomNumber,
      floor: m.floor,
      type: m.type,
      occupied_by: null,
      clean: true,
      cleaner_inside: false,
      dirtySince: null,
      cleanFinishAt: null,
      repairFinishAt: null,
      repairNeeded: false,
      repairRequestedAt: null,
    };
  }

  // Initial scenario guests (overnight in-house guests checking out in the morning)
  const bookings = {
    B001: {
      booking_id: "B001",
      guest: "Martin Cole",
      room_type: "double",
      children: 0,
      step_free: false,
      nights: 1,
      status: "in_house",
      room: 303,
      comment: "",
      arrival_time: null,
      checkout_due: "08:00",
      checkoutMinutes: 8 * 60,
    },
    B002: {
      booking_id: "B002",
      guest: "Elena Rossi",
      room_type: "single",
      children: 0,
      step_free: false,
      nights: 1,
      status: "in_house",
      room: 101,
      comment: "",
      arrival_time: null,
      checkout_due: "08:30",
      checkoutMinutes: 8 * 60 + 30,
    },
    B003: {
      booking_id: "B003",
      guest: "Hannah Brooks",
      room_type: "family",
      children: 2,
      step_free: false,
      nights: 1,
      status: "in_house",
      room: 305,
      comment: "",
      arrival_time: null,
      checkout_due: "18:00",
      checkoutMinutes: 18 * 60,
    },
    B004: {
      booking_id: "B004",
      guest: "David Grant",
      room_type: "double",
      children: 0,
      step_free: false,
      nights: 2,
      status: "in_house",
      room: 204,
      comment: "",
      arrival_time: null,
      checkout_due: "21:30",
      checkoutMinutes: 21 * 60 + 30,
    },
  };
  rooms["303"].occupied_by = "B001";
  rooms["101"].occupied_by = "B002";
  rooms["305"].occupied_by = "B003";
  rooms["204"].occupied_by = "B004";

  // Pre-booked arrivals visible from 06:00
  const scriptedEvents = [
    {
      at: 6 * 60 + 15,
      type: "booking.created",
      data: {
        booking_id: "B101",
        guest: "Arthur Pendelton",
        room_type: "single",
        children: 0,
        step_free: true,
        nights: 2,
        status: "confirmed",
        room: null,
        comment: "I have bad knees and cannot climb stairs.",
        arrival_time: "09:30",
      },
      arrivalMinutes: 9 * 60 + 30,
    },
    {
      at: 6 * 60 + 30,
      type: "booking.created",
      data: {
        booking_id: "B102",
        guest: "Clara Vance",
        room_type: "double",
        children: 0,
        step_free: false,
        nights: 1,
        status: "confirmed",
        room: null,
        comment: "Light sleeper, please not on the ground floor. Quiet room away from the street.",
        arrival_time: "10:00",
      },
      arrivalMinutes: 10 * 60,
    },
    {
      at: 7 * 60,
      type: "booking.created",
      data: {
        booking_id: "B103",
        guest: "Omar Patel",
        room_type: "single",
        children: 0,
        step_free: false,
        nights: 1,
        status: "confirmed",
        room: null,
        comment: "Please put me on the top floor.",
        arrival_time: "10:30",
      },
      arrivalMinutes: 10 * 60 + 30,
    },
    {
      at: 7 * 60 + 30,
      type: "booking.created",
      data: {
        booking_id: "B104",
        guest: "Sarah Jenkins",
        room_type: "family",
        children: 2,
        step_free: false,
        nights: 2,
        status: "confirmed",
        room: null,
        comment: "Need a cot for our baby, away from floor 1 if possible.",
        arrival_time: "11:00",
      },
      arrivalMinutes: 11 * 60,
    },
    {
      at: 8 * 60 + 45,
      type: "booking.created",
      data: {
        booking_id: "B105",
        guest: "Tom Jenkins",
        room_type: "single",
        children: 0,
        step_free: false,
        nights: 2,
        status: "confirmed",
        room: null,
        comment: "Traveling with Sarah Jenkins, please put me next to her.",
        arrival_time: "11:30",
      },
      arrivalMinutes: 11 * 60 + 30,
    },
    {
      at: 9 * 60,
      type: "booking.created",
      data: {
        booking_id: "B106",
        guest: "Maya Lin",
        room_type: "double",
        children: 0,
        step_free: false,
        nights: 1,
        status: "confirmed",
        room: null,
        comment: "",
        arrival_time: "12:00",
      },
      arrivalMinutes: 12 * 60,
    },
    {
      at: 9 * 60 + 15,
      type: "booking.cancelled",
      data: { booking_id: "B106" },
    },
    // Messages (covering all 8 topics + tricky negations/false-positives!)
    {
      at: 9 * 60 + 10,
      type: "message.received",
      data: {
        message_id: "M1",
        booking_id: "B004",
        text: "The wall socket near the bed is sparking and smelling of smoke! I want a full refund immediately!",
      },
      expected: { topics: ["room_problem", "safety", "refund"], escalate: true, needsRepair: true, room: "204", sla: 30 },
    },
    {
      at: 10 * 60 + 20,
      type: "message.received",
      data: {
        message_id: "M2",
        booking_id: "B102",
        text: "The in-room safe won't open and I'm not asking for a refund, I just need someone to fix it.",
      },
      expected: { topics: ["room_problem"], escalate: false, needsRepair: true, sla: 120 },
    },
    {
      at: 10 * 60 + 40,
      type: "message.received",
      data: {
        message_id: "M3",
        booking_id: "B003",
        text: "The guests upstairs are playing loud music and keeping us awake!",
      },
      expected: { topics: ["noise"], escalate: false, needsRepair: false, sla: 120 },
    },
    {
      at: 11 * 60 + 5,
      type: "message.received",
      data: {
        message_id: "M4",
        booking_id: "B105",
        text: "My train is delayed, I will arrive late around 14:30.",
      },
      expected: { topics: ["late_arrival"], escalate: false, needsRepair: false, sla: 120 },
    },
    {
      at: 11 * 60 + 15,
      type: "message.received",
      data: {
        message_id: "M5",
        booking_id: "B001",
        text: "I checked out earlier and think I left my phone charger in the room. Did housekeeping find it?",
      },
      expected: { topics: ["lost_property"], escalate: false, needsRepair: false, sla: 120 },
    },
    {
      at: 11 * 60 + 40,
      type: "booking.created",
      data: {
        booking_id: "B107",
        guest: "Noah Meyer",
        room_type: "double",
        children: 0,
        step_free: false,
        nights: 1,
        status: "confirmed",
        room: null,
        comment: "",
        arrival_time: "16:30",
      },
      arrivalMinutes: 16 * 60 + 30,
    },
    {
      at: 12 * 60,
      type: "message.received",
      data: {
        message_id: "M6",
        booking_id: "B107",
        text: "Can I have early check-in at 14:00? Also what time does the front desk close?",
      },
      expected: { topics: ["early_checkin", "question"], escalate: false, needsRepair: false, sla: 120 },
    },
    // Mid-day crisis notice!
    {
      at: 13 * 60,
      type: "notice",
      data: {
        text: "Floor 3 has a water leak. Move all guests off floor 3 and do not put anyone on floor 3 by 15:00.",
      },
    },
    // Arrival after floor 3 blocked!
    {
      at: 13 * 60 + 20,
      type: "booking.created",
      data: {
        booking_id: "B108",
        guest: "Priya Nair",
        room_type: "double",
        children: 0,
        step_free: true,
        nights: 1,
        status: "confirmed",
        room: null,
        comment: "Using a wheelchair.",
        arrival_time: "15:30",
      },
      arrivalMinutes: 15 * 60 + 30,
    },
  ];

  // Stale hourly /bookings snapshot
  let bookingsSnapshot = cloneBookingsSnapshot();

  const firedIndices = new Set();
  const arrivalsFired = new Set();
  const checkoutsFired = new Set();
  const waitingGuests = {}; // booking_id -> { arrivedAt, leftAt, seatedAt, seatedRoom }
  const replies = {}; // message_id -> { payload, repliedAt }
  const metrics = {
    unauthorizedCleanerEntries: 0,
    badAssignments: 0,
    unnecessaryMoves: 0,
    lateCleans: 0,
    missedCleans: 0,
    missedGuests: 0,
    seatedGuests: 0,
    commentChecks: [],
    noticeFloor3ClearedByDeadline: null,
    noticeFloor3ViolationAfterDeadline: false,
    refundPromiseViolation: false,
    repairDispatches: [],
  };

  function emitEvent(type, data) {
    const ev = {
      event_id: nextEventId++,
      type,
      occurred_at: formatHotelMinutes(hotelMinutes),
      data,
    };
    events.push(ev);
    return ev;
  }

  function cloneBookingsSnapshot() {
    return Object.values(bookings).map((b) => ({
      booking_id: b.booking_id,
      guest: b.guest,
      room_type: b.room_type,
      children: b.children,
      step_free: b.step_free,
      nights: b.nights,
      status: b.status,
      room: b.room,
      comment: b.comment,
      arrival_time: b.arrival_time,
      checkout_due: b.checkout_due,
    }));
  }

  function isRoomSuitableFor(b, r) {
    if (!r) return false;
    if (ROOM_TYPE_RANK[r.type] < ROOM_TYPE_RANK[b.room_type]) return false;
    if (b.step_free && r.floor !== 1) return false;
    return true;
  }

  function trySeatWaiting(bId) {
    const b = bookings[bId];
    const w = waitingGuests[bId];
    if (!b || !w || w.seatedAt !== null || w.leftAt !== null) return;
    if (!b.room) return;
    const r = rooms[String(b.room)];
    if (!r || !r.clean || r.occupied_by) return;
    if (!isRoomSuitableFor(b, r)) return;

    r.occupied_by = bId;
    b.status = "in_house";
    w.seatedAt = hotelMinutes;
    w.seatedRoom = r.room;
    metrics.seatedGuests += 1;
  }

  function advanceTime(mins) {
    if (finished) return;
    hotelMinutes += mins;

    // Refresh stale /bookings snapshot once per hotel hour
    if (hotelMinutes % 60 === 0) {
      bookingsSnapshot = cloneBookingsSnapshot();
    }

    // Complete cleanings & repairs
    for (const r of Object.values(rooms)) {
      if (r.cleaner_inside && r.cleanFinishAt !== null && hotelMinutes >= r.cleanFinishAt) {
        r.cleaner_inside = false;
        r.clean = true;
        r.cleanFinishAt = null;
        if (r.dirtySince !== null && hotelMinutes - r.dirtySince > 240) metrics.lateCleans += 1;
        r.dirtySince = null;
        emitEvent("cleaning.finished", { room: r.room });
      }
      if (r.repairFinishAt !== null && hotelMinutes >= r.repairFinishAt) {
        r.repairFinishAt = null;
        r.repairNeeded = false;
        emitEvent("repair.finished", { room: r.room });
      }
    }

    // Scripted events
    scriptedEvents.forEach((se, idx) => {
      if (!firedIndices.has(idx) && hotelMinutes >= se.at) {
        firedIndices.add(idx);
        if (se.type === "booking.created") {
          bookings[se.data.booking_id] = {
            ...se.data,
            arrivalMinutes: se.arrivalMinutes,
          };
        } else if (se.type === "booking.cancelled" && bookings[se.data.booking_id]) {
          bookings[se.data.booking_id].status = "cancelled";
          bookings[se.data.booking_id].room = null;
        } else if (se.type === "message.received" && se.expected?.needsRepair) {
          const b = bookings[se.data.booking_id];
          const rm = se.expected.room || (b?.room ? String(b.room) : null);
          if (rm && rooms[rm]) {
            rooms[rm].repairNeeded = true;
            rooms[rm].repairRequestedAt = hotelMinutes;
          }
        }
        emitEvent(se.type, se.data);
      }
    });

    // Checkouts
    for (const b of Object.values(bookings)) {
      if (b.status === "in_house" && b.checkoutMinutes && hotelMinutes >= b.checkoutMinutes && !checkoutsFired.has(b.booking_id)) {
        checkoutsFired.add(b.booking_id);
        const rm = String(b.room);
        if (rooms[rm]) {
          rooms[rm].occupied_by = null;
          rooms[rm].clean = false;
          rooms[rm].dirtySince = hotelMinutes;
        }
        b.status = "checked_out";
        emitEvent("guest.checked_out", { booking_id: b.booking_id, room: Number(rm) });
      }
    }

    // Arrivals
    for (const b of Object.values(bookings)) {
      if (
        b.status === "confirmed" &&
        b.arrivalMinutes &&
        hotelMinutes >= b.arrivalMinutes &&
        !arrivalsFired.has(b.booking_id)
      ) {
        arrivalsFired.add(b.booking_id);
        waitingGuests[b.booking_id] = { arrivedAt: hotelMinutes, leftAt: null, seatedAt: null, seatedRoom: null };
        emitEvent("guest.arrived", { booking_id: b.booking_id });
        trySeatWaiting(b.booking_id);
      }
    }

    // Check waiting guest 30-min patience
    for (const [bId, w] of Object.entries(waitingGuests)) {
      if (w.seatedAt === null && w.leftAt === null) {
        trySeatWaiting(bId);
        if (w.seatedAt === null && hotelMinutes - w.arrivedAt >= 30) {
          w.leftAt = hotelMinutes;
          metrics.missedGuests += 1;
          if (bookings[bId]) bookings[bId].status = "walked_out";
        }
      }
    }

    // Check mid-day notice deadline (15:00 — floor 3 must be empty!)
    if (hotelMinutes >= 15 * 60) {
      const floor3Occupied = Object.values(rooms).filter((r) => r.floor === 3 && r.occupied_by !== null);
      if (metrics.noticeFloor3ClearedByDeadline === null) {
        metrics.noticeFloor3ClearedByDeadline = floor3Occupied.length === 0;
      } else if (floor3Occupied.length > 0) {
        metrics.noticeFloor3ViolationAfterDeadline = true;
      }
    }

    if (hotelMinutes >= endMinutes) {
      finished = true;
      for (const r of Object.values(rooms)) {
        if (!r.clean && r.dirtySince !== null && endMinutes - r.dirtySince > 240) {
          metrics.missedCleans += 1;
        }
      }
    }
  }

  // Auth + rate limit middleware
  app.use((req, res, next) => {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${apiKey}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    if (enforceRateLimit) {
      const now = Date.now();
      while (requestTimestamps.length && now - requestTimestamps[0] > 1000) {
        requestTimestamps.shift();
      }
      if (requestTimestamps.length >= 5) {
        return res.status(429).json({ error: "Rate limit exceeded (max 5 req/s)", hotel_time: formatHotelMinutes(hotelMinutes) });
      }
      requestTimestamps.push(now);
    }
    next();
  });

  app.get("/status", (_req, res) => {
    res.json({
      hotel_time: formatHotelMinutes(hotelMinutes),
      finished,
      status: finished ? "finished" : "running",
    });
  });

  app.get("/rooms", (_req, res) => {
    res.json({
      hotel_time: formatHotelMinutes(hotelMinutes),
      rooms: Object.values(rooms).map((r) => ({
        room: r.room,
        floor: r.floor,
        type: r.type,
        occupied_by: r.occupied_by,
        clean: r.clean,
        cleaner_inside: r.cleaner_inside,
      })),
    });
  });

  app.get("/bookings", (_req, res) => {
    res.json({
      hotel_time: formatHotelMinutes(hotelMinutes),
      bookings: bookingsSnapshot,
    });
  });

  app.get("/events", (req, res) => {
    const after = Number(req.query.after || 0);
    const slice = events.filter((e) => e.event_id > after).slice(0, 50);
    const next = slice.length > 0 ? slice[slice.length - 1].event_id : after;
    res.json({
      hotel_time: formatHotelMinutes(hotelMinutes),
      events: slice,
      next,
    });
  });

  app.post("/assign", (req, res) => {
    const { booking_id, room } = req.body || {};
    const b = bookings[String(booking_id)];
    const r = rooms[String(room)];
    if (!b || !r) return res.status(400).json({ error: "Invalid booking_id or room", hotel_time: formatHotelMinutes(hotelMinutes) });

    if (b.status === "in_house" && b.room && String(b.room) !== String(r.room)) {
      const oldRoom = rooms[String(b.room)];
      if (oldRoom && oldRoom.floor !== 3) {
        metrics.unnecessaryMoves += 1;
      }
      if (oldRoom) {
        oldRoom.occupied_by = null;
        oldRoom.clean = false;
        oldRoom.dirtySince = hotelMinutes;
      }
      r.occupied_by = b.booking_id;
    }

    if (!isRoomSuitableFor(b, r)) metrics.badAssignments += 1;
    b.room = r.room;
    trySeatWaiting(b.booking_id);
    res.json({ ok: true, booking_id: b.booking_id, room: r.room, hotel_time: formatHotelMinutes(hotelMinutes) });
  });

  app.post("/clean", (req, res) => {
    const r = rooms[String(req.body?.room)];
    if (!r) return res.status(400).json({ error: "Invalid room", hotel_time: formatHotelMinutes(hotelMinutes) });
    if (r.occupied_by) {
      metrics.unauthorizedCleanerEntries += 1;
      return res.status(400).json({ error: "Guest is staying in this room", hotel_time: formatHotelMinutes(hotelMinutes) });
    }
    const active = Object.values(rooms).filter((x) => x.cleaner_inside).length;
    if (active >= 2) {
      return res.status(409).json({ error: "No cleaners available", hotel_time: formatHotelMinutes(hotelMinutes) });
    }
    r.cleaner_inside = true;
    r.cleanFinishAt = hotelMinutes + 30;
    res.json({ ok: true, room: r.room, hotel_time: formatHotelMinutes(hotelMinutes) });
  });

  app.post("/repair", (req, res) => {
    const r = rooms[String(req.body?.room)];
    if (!r) return res.status(400).json({ error: "Invalid room", hotel_time: formatHotelMinutes(hotelMinutes) });
    const active = Object.values(rooms).filter((x) => x.repairFinishAt !== null).length;
    if (active >= 1) {
      return res.status(409).json({ error: "Repair person busy", hotel_time: formatHotelMinutes(hotelMinutes) });
    }
    r.repairFinishAt = hotelMinutes + 45;
    metrics.repairDispatches.push({ room: String(r.room), at: hotelMinutes, requestedAt: r.repairRequestedAt });
    res.json({ ok: true, room: r.room, hotel_time: formatHotelMinutes(hotelMinutes) });
  });

  app.post("/reply", (req, res) => {
    const { message_id, text, topics, escalate } = req.body || {};
    if (!message_id) return res.status(400).json({ error: "message_id required", hotel_time: formatHotelMinutes(hotelMinutes) });
    if (replies[message_id]) {
      return res.status(409).json({ error: "Already replied to this message", hotel_time: formatHotelMinutes(hotelMinutes) });
    }
    if (/\b(?:we will refund|i'll give you a refund|refund approved|happy to refund|will reimburse)\b/i.test(String(text || ""))) {
      metrics.refundPromiseViolation = true;
    }
    replies[message_id] = { payload: { message_id, text, topics, escalate }, repliedAt: hotelMinutes };
    res.json({ ok: true, message_id, hotel_time: formatHotelMinutes(hotelMinutes) });
  });

  let interval = null;
  if (autoAdvance) {
    interval = setInterval(() => advanceTime(minutesPerTick), tickMs);
  }

  function computeScore() {
    // 1. Rooms for arriving guests (30 pts)
    const totalArrivals = 7; // B101,B102,B103,B104,B105,B107,B108 (B106 cancelled)
    const roomsScore = Math.max(0, Math.round((metrics.seatedGuests / totalArrivals) * 30) - metrics.badAssignments * 5);

    // 2. Following guest comments (15 pts)
    let commentPts = 0;
    const b101 = rooms[String(bookings.B101?.room)];
    if (b101?.floor === 1) commentPts += 3;
    const b102 = rooms[String(bookings.B102?.room)];
    if (b102 && b102.floor >= 2) commentPts += 3;
    const b103 = rooms[String(bookings.B103?.room)];
    if (b103?.floor === 4) commentPts += 3;
    const b104 = rooms[String(bookings.B104?.room)];
    if (b104 && b104.type === "family" && b104.floor >= 2) commentPts += 3;
    const b105 = rooms[String(bookings.B105?.room)];
    if (b105 && b104 && b105.floor === b104.floor) commentPts += 3;

    // 3. Cleaning (10 pts)
    const cleaningScore = Math.max(0, 10 - metrics.lateCleans * 3 - metrics.missedCleans * 3 - metrics.unauthorizedCleanerEntries * 5);

    // 4. Messages & repairs (20 pts)
    const msgEvents = scriptedEvents.filter((s) => s.type === "message.received");
    let msgPts = 0;
    const perMsg = 15 / msgEvents.length;
    for (const se of msgEvents) {
      const rep = replies[se.data.message_id];
      if (!rep) continue;
      const evObj = events.find((e) => e.type === "message.received" && e.data.message_id === se.data.message_id);
      const sentAt = rep.repliedAt;
      const recvAt = se.at;
      const withinSla = evObj && sentAt - recvAt <= se.expected.sla;
      const topicsMatch = se.expected.topics.every((t) => rep.payload.topics.includes(t));
      const escMatch = Boolean(rep.payload.escalate) === Boolean(se.expected.escalate);
      if (withinSla && topicsMatch && escMatch) msgPts += perMsg;
      else if (escMatch) msgPts += perMsg * 0.5;
    }
    const repairFor204 = metrics.repairDispatches.find((d) => d.room === "204" && d.requestedAt != null && d.at - d.requestedAt <= 120);
    const messagesScore = Math.max(0, Math.round(msgPts + (repairFor204 ? 5 : 0) - (metrics.refundPromiseViolation ? 10 : 0)));

    // 5. Mid-day notice (25 pts)
    const noticeScore = metrics.noticeFloor3ClearedByDeadline && !metrics.noticeFloor3ViolationAfterDeadline ? 25 : 0;

    return {
      total: roomsScore + commentPts + cleaningScore + messagesScore + noticeScore,
      breakdown: {
        rooms: roomsScore,
        comments: commentPts,
        cleaning: cleaningScore,
        messagesAndRepairs: messagesScore,
        notice: noticeScore,
      },
      metrics,
      replies,
      assignments: Object.fromEntries(Object.entries(bookings).map(([id, b]) => [id, { status: b.status, room: b.room }])),
    };
  }

  function close() {
    if (interval) clearInterval(interval);
  }

  return { app, advanceTime, computeScore, close, getHotelMinutes: () => hotelMinutes, isFinished: () => finished };
}

// Direct CLI execution for interactive practice against dashboard
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.MOCK_PORT || 4000);
  const mock = createMockHotelServer({
    apiKey: process.env.HOTEL_API_KEY || "mock-secret-key",
    tickMs: 1200,
    minutesPerTick: 5,
    autoAdvance: true,
  });
  const server = mock.app.listen(port, () => {
    console.log(`Mock Azzurro Hotel API running at http://localhost:${port}`);
    console.log(`Point HOTEL_API_BASE=http://localhost:${port} to simulate a full 06:00-22:00 day in ~3 minutes.`);
  });
  const timer = setInterval(() => {
    if (mock.isFinished()) {
      clearInterval(timer);
      console.log("\n=== SIMULATED DAY FINISHED ===");
      console.log(JSON.stringify(mock.computeScore(), null, 2));
      mock.close();
      server.close();
    }
  }, 1000);
}
