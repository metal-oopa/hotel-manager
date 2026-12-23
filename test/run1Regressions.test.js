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

test("engine auto-paginates GET /bookings when pagination metadata is present", async () => {
  const app = express();
  app.get("/bookings", (req, res) => {
    const page = Number(req.query.page || 1);
    if (page === 1) {
      res.json({
        hotel_time: "06:10",
        page: 1,
        total_pages: 2,
        bookings: [{ booking_id: "B1", guest: "Page One", room_type: "single", status: "expected" }],
      });
    } else {
      res.json({
        hotel_time: "06:10",
        page: 2,
        total_pages: 2,
        bookings: [{ booking_id: "B2", guest: "Page Two", room_type: "double", status: "expected", comment: "Wheelchair user." }],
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
    assert.ok(engine.store.bookings.B2);
    assert.equal(engine.store.bookings.B2.constraints.requireFloor1, true);
  } finally {
    engine.stop();
    server.close();
  }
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
