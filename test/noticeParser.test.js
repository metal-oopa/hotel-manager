import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNotice } from "../src/noticeParser.js";

test("parses floor water leak evacuation with deadline", () => {
  const p = parseNotice("Floor 3 has a water leak. Move all guests off floor 3 and do not put anyone on floor 3 by 15:00.", 13 * 60);
  assert.equal(p.deadlineMinutes, 15 * 60);
  assert.equal(p.deadlineFormatted, "15:00");
  assert.equal(p.confidence, "high");
  assert.ok(p.actions.some((a) => a.type === "evacuate_and_block_floors" && a.floors.includes(3)));
});

test("parses specific room range closure", () => {
  const p = parseNotice("Rooms 201-203 are out of service for painting until 17:30.", 12 * 60);
  assert.equal(p.deadlineFormatted, "17:30");
  assert.ok(p.actions.some((a) => a.type === "block_rooms" && a.rooms.join(",") === "201,202,203"));
});

test("parses cleaner shortage notice", () => {
  const p = parseNotice("One cleaner called in sick, only 1 cleaner is available for the rest of the day.", 11 * 60);
  assert.equal(p.confidence, "high");
  assert.ok(p.actions.some((a) => a.type === "set_max_cleaners" && a.value === 1));
});

test("parses elevator outage notice", () => {
  const p = parseNotice("The lift is out of order. Do not assign new guests above floor 2 until 18:00.", 12 * 60);
  assert.equal(p.confidence, "high");
  assert.ok(p.actions.some((a) => a.type === "elevator_outage" && a.blockNewAssignmentsAboveFloor === 2));
});

test("parses VIP hold quota notice", () => {
  const p = parseNotice("Please hold 2 double rooms clean and empty by 16:00 for a VIP group.", 12 * 60);
  assert.equal(p.deadlineFormatted, "16:00");
  assert.ok(p.actions.some((a) => a.type === "hold_quota" && a.count === 2 && a.roomType === "double"));
});

test("respects negated close phrasing", () => {
  const p = parseNotice("False alarm: do not evacuate floor 2.", 13 * 60);
  assert.ok(!p.actions.some((a) => a.type === "evacuate_and_block_floors"));
});
