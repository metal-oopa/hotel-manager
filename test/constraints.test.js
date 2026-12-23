import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBookingConstraints } from "../src/constraints.js";

test("step_free and mobility comments require floor 1", () => {
  const c1 = parseBookingConstraints({ booking_id: "1", room_type: "single", step_free: true, comment: "" });
  assert.equal(c1.requireFloor1, true);

  const c2 = parseBookingConstraints({ booking_id: "2", room_type: "double", step_free: false, comment: "I have bad knees and cannot climb stairs." });
  assert.equal(c2.requireFloor1, true);

  const c3 = parseBookingConstraints({ booking_id: "3", room_type: "single", step_free: false, comment: "No stairs please, wheelchair user." });
  assert.equal(c3.requireFloor1, true);
});

test("negated ground floor avoids floor 1 instead of requiring it", () => {
  const c = parseBookingConstraints({
    booking_id: "4",
    room_type: "double",
    step_free: false,
    comment: "Light sleeper, please not on the ground floor. Quiet room away from the street.",
  });
  assert.equal(c.requireFloor1, false);
  assert.ok(c.avoidFloors.includes(1));
  assert.equal(c.quiet, true);
});

test("top floor and room avoidance parsed accurately", () => {
  const c = parseBookingConstraints({
    booking_id: "5",
    room_type: "single",
    comment: "Please put me on the top floor, avoid room 401.",
  });
  assert.equal(c.topFloor, true);
  assert.ok(c.preferredFloors.includes(4));
  assert.ok(c.avoidRooms.includes("401"));
});

test("linked guest comments resolve by name and booking id", () => {
  const all = [
    { booking_id: "B1", guest: "Sarah Jenkins", room_type: "family" },
    { booking_id: "B2", guest: "Tom Jenkins", room_type: "single", comment: "Traveling with Sarah Jenkins, please put me next to her." },
    { booking_id: "B3", guest: "Sam Lee", room_type: "double", comment: "Same floor as B1 please." },
  ];
  const cTom = parseBookingConstraints(all[1], all);
  assert.ok(cTom.adjacentBookingIds.includes("B1"));
  assert.ok(cTom.sameFloorBookingIds.includes("B1"));

  const cSam = parseBookingConstraints(all[2], all);
  assert.ok(cSam.sameFloorBookingIds.includes("B1"));
});

test("baby cot / family request prefers family room", () => {
  const c = parseBookingConstraints({
    booking_id: "6",
    room_type: "double",
    children: 1,
    comment: "Need a cot for our baby.",
  });
  assert.equal(c.preferFamily, true);
  assert.equal(c.preferMinRank, 3);
});

test("Run 1 regression comments parsed accurately", () => {
  // Daniel Okafor
  const daniel = parseBookingConstraints({
    booking_id: "B4001",
    room_type: "single",
    comment: "My sister is joining me now, so we need a bigger bed than I booked.",
  });
  assert.ok(daniel.minRoomRank >= 2, `Expected rank >= 2, got ${daniel.minRoomRank}`);

  // Maria Evans
  const maria = parseBookingConstraints({
    booking_id: "B3987",
    room_type: "single",
    comment: "I am scared of heights, nothing above the second floor please.",
  });
  assert.ok(maria.avoidFloors.includes(3));
  assert.ok(maria.avoidFloors.includes(4));
  assert.deepEqual(maria.allowedFloors, [1, 2]);

  // Aisha Okafor
  const aisha = parseBookingConstraints({
    booking_id: "B3977",
    room_type: "single",
    comment: "My father uses a wheelchair.",
  });
  assert.equal(aisha.requireFloor1, true);

  // Zoe Quinn (Run 2)
  const zoe = parseBookingConstraints({
    booking_id: "B4756",
    room_type: "family",
    comment: "Street noise keeps me awake, so please put us on floor 3 or higher.",
  });
  assert.ok(zoe.avoidFloors.includes(1));
  assert.ok(zoe.avoidFloors.includes(2));
  assert.equal(zoe.highFloor, true);
  assert.equal(zoe.quiet, true);
});
