import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { loadConfig } from "../src/config.js";
import { HotelApiError } from "../src/apiClient.js";
import { HotelStateStore } from "../src/stateStore.js";
import { HotelEngine } from "../src/hotelEngine.js";
import { createRunLogger } from "../src/logger.js";

test("HotelApiError recognizes Run 1 duplicate reply/clean messages", () => {
  const errReply = new HotelApiError("This message already has a reply.", { status: 409, body: { error: "This message already has a reply." } });
  assert.equal(errReply.isAlreadyReplied, true);

  const errClean = new HotelApiError("A cleaner is already in that room.", { status: 409, body: { error: "A cleaner is already in that room." } });
  assert.equal(errClean.isAlreadyCleaning, true);
});

test("stateStore deduplicates string event_ids and prevents out-of-order booking.created from reviving cancelled booking", () => {
  const config = loadConfig();
  config.stateFile = path.join(os.tmpdir(), `azzurro-ooo-${Date.now()}.json`);
  const store = new HotelStateStore(config);

  const first = store.applyEvent({ event_id: "E8", type: "booking.created", occurred_at: "08:59", data: { booking_id: "B4008", guest: "Liam", room_type: "family" } });
  const dup = store.applyEvent({ event_id: "E8", type: "booking.created", occurred_at: "08:59", data: { booking_id: "B4008", guest: "Liam", room_type: "family" } });
  assert.equal(first.handled, true);
  assert.equal(dup.handled, false);
  assert.equal(dup.kind, "duplicate");

  // Out-of-order: E16 cancel arrives BEFORE E11 create!
  store.applyEvent({ event_id: "E16", type: "booking.cancelled", occurred_at: "09:43", data: { booking_id: "B4009" } });
  store.applyEvent({ event_id: "E11", type: "booking.created", occurred_at: "09:28", data: { booking_id: "B4009", guest: "Arjun Young", room_type: "double" } });
  assert.equal(store.bookings.B4009.cancelled, true);
  assert.equal(store.bookings.B4009.status, "cancelled");
  assert.equal(store.bookings.B4009.guest, "Arjun Young");
});

test("engine auto-paginates GET /bookings using Run 2's exact { page, pages } schema", async () => {
  const app = express();
  app.get("/bookings", (req, res) => {
    const page = Number(req.query.page || 1);
    if (page === 1) {
      res.json({
        report_time: "06:00",
        hotel_time: "06:10",
        page: 1,
        pages: 3,
        bookings: [{ booking_id: "B1", guest: "Page One", room_type: "single", status: "in_house", room: 201 }],
      });
    } else if (page === 2) {
      res.json({
        report_time: "06:00",
        hotel_time: "06:10",
        page: 2,
        pages: 3,
        bookings: [{ booking_id: "B4756", guest: "Zoe Quinn", room_type: "family", status: "expected", comment: "Street noise keeps me awake, so please put us on floor 3 or higher." }],
      });
    } else {
      res.json({
        report_time: "06:00",
        hotel_time: "06:10",
        page: 3,
        pages: 3,
        bookings: [{ booking_id: "B4759", guest: "Jack Lopez", room_type: "double", step_free: true, status: "expected", comment: "Cannot use stairs." }],
      });
    }
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;

  const config = loadConfig();
  config.hotelApiBase = `http://127.0.0.1:${port}`;
  config.hotelApiKey = "k";
  config.maxRps = 50;
  config.stateFile = path.join(os.tmpdir(), `azzurro-page-${Date.now()}.json`);
  const engine = new HotelEngine(config);

  try {
    await engine._refreshBookings();
    assert.ok(engine.store.bookings.B1);
    assert.ok(engine.store.bookings.B4756);
    assert.ok(engine.store.bookings.B4759);
    assert.ok(engine.store.bookings.B4756.constraints.avoidFloors.includes(2));
    assert.equal(engine.store.bookings.B4759.constraints.requireFloor1, true);
  } finally {
    engine.stop();
    server.close();
  }
});

test("applyNoticePlan is idempotent when clicked multiple times", async () => {
  const config = loadConfig();
  config.stateFile = path.join(os.tmpdir(), `azzurro-idemp-${Date.now()}.json`);
  const engine = new HotelEngine(config);
  engine.store.applyEvent({
    event_id: "E36",
    type: "notice",
    occurred_at: "14:15",
    data: { text: "Rooms 204 and 402 must be empty and clean by 17:13." },
  });
  await engine._processPendingNotices();
  const noticeId = engine.store.notices[0].id;
  const first = await engine.applyNoticePlan(noticeId);
  const second = await engine.applyNoticePlan(noticeId);
  assert.equal(first.alreadyApplied, undefined);
  assert.equal(second.alreadyApplied, true);
  engine.stop();
});

test("createRunLogger creates a new timestamped log file and tees console output", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "azzurro-logs-"));
  const logger = createRunLogger({ logDir: tmpDir, prefix: "run", enabled: true });
  try {
    logger.installConsoleTee();
    console.log("[09:00] [SYSTEM] hello run log");
    logger.write("schema diagnostic sample");
    logger.restoreConsole();
    assert.ok(fs.existsSync(logger.filePath));
    const content = fs.readFileSync(logger.filePath, "utf8");
    assert.match(content, /hello run log/);
    assert.match(content, /schema diagnostic sample/);
  } finally {
    logger.restoreConsole();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Run 3 regression: runTick re-schedules polling timer when colliding with _ticking lock", async () => {
  const config = loadConfig();
  config.stateFile = path.join(os.tmpdir(), `azzurro-lock-${Date.now()}.json`);
  config.pollIntervalMs = 500;
  const engine = new HotelEngine(config);
  engine.running = true;
  engine._ticking = true;

  try {
    await engine.runTick();
    assert.ok(engine._timer !== null, "Expected polling timer to be re-scheduled even when _ticking is true!");
  } finally {
    engine._ticking = false;
    engine.stop();
  }
});

test("Run 3 regression: departed guest is never reassigned before guest.checked_out event arrives", () => {
  const config = loadConfig();
  config.stateFile = path.join(os.tmpdir(), `azzurro-depart-${Date.now()}.json`);
  const store = new HotelStateStore(config);
  store.hotelMinutes = 8 * 60 + 34;

  // Guest was in house in room 204
  store.applyBookingsSnapshot([
    { booking_id: "B3549", guest: "Kavya Murphy", room_type: "double", status: "in_house", room: 204 },
  ]);
  store.applyRoomsSnapshot({
    rooms: [{ room: 204, floor: 2, type: "double", occupied_by: "B3549", clean: true, cleaner_inside: false }],
  });
  // Room 204 flips unoccupied + dirty BEFORE guest.checked_out event arrives
  store.applyRoomsSnapshot({
    rooms: [{ room: 204, floor: 2, type: "double", occupied_by: null, clean: false, cleaner_inside: false }],
  });

  assert.equal(store.bookings.B3549.inHouse, false);
  assert.equal(store.bookings.B3549.wasInHouse, true);
});
