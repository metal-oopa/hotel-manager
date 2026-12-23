import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createMockHotelServer } from "../scripts/mockHotelServer.js";
import { loadConfig } from "../src/config.js";
import { HotelEngine } from "../src/hotelEngine.js";

test("full simulated hotel day reaches 100/100 score across all 5 categories", async () => {
  const tmpState = path.join(os.tmpdir(), `azzurro-test-${Date.now()}.json`);
  const mock = createMockHotelServer({
    apiKey: "integration-key",
    autoAdvance: false,
    enforceRateLimit: false,
  });

  const server = await new Promise((resolve) => {
    const s = mock.app.listen(0, () => resolve(s));
  });
  const port = server.address().port;

  const config = loadConfig();
  config.hotelApiBase = `http://127.0.0.1:${port}`;
  config.hotelApiKey = "integration-key";
  config.stateFile = tmpState;
  config.noticeAutoApply = true;
  config.maxRps = 50; // speed up test only (mock rate limit off)
  config.roomsRefreshMs = 0;
  config.bookingsRefreshMs = 0;
  config.ai.enabled = false;

  const engine = new HotelEngine(config);

  try {
    // Advance full day from 06:00 to 22:00 in 10-minute hotel increments
    while (!mock.isFinished()) {
      await engine.runTick();
      mock.advanceTime(10);
    }
    // One final tick to observe finished state
    await engine.runTick();

    const score = mock.computeScore();
    assert.equal(score.metrics.unauthorizedCleanerEntries, 0, "Must never send a cleaner into an occupied room");
    assert.equal(score.metrics.refundPromiseViolation, false, "Must never promise a refund");
    assert.equal(score.metrics.badAssignments, 0, "Zero unsuitable assignments");
    assert.equal(score.metrics.missedGuests, 0, "Zero guests should walk out");
    assert.equal(score.breakdown.rooms, 30, `Rooms score expected 30, got ${JSON.stringify(score.breakdown)}`);
    assert.equal(score.breakdown.comments, 15, `Comments score expected 15, got ${JSON.stringify(score)}`);
    assert.equal(score.breakdown.cleaning, 10, `Cleaning score expected 10, got ${JSON.stringify(score.breakdown)}`);
    assert.equal(score.breakdown.messagesAndRepairs, 20, `Messages & repairs expected 20, got ${JSON.stringify(score)}`);
    assert.equal(score.breakdown.notice, 25, `Notice score expected 25, got ${JSON.stringify(score.breakdown)}`);
    assert.equal(score.total, 100, `Expected 100/100 score, got ${score.total}`);
  } finally {
    engine.stop();
    mock.close();
    server.close();
    if (fs.existsSync(tmpState)) fs.unlinkSync(tmpState);
  }
});
