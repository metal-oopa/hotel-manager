import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { HotelStateStore } from "../src/stateStore.js";
import { computeRoomAssignments } from "../src/allocator.js";
import { planCleanDispatches, planRepairDispatches } from "../src/scheduler.js";

function makeStore() {
  const config = loadConfig();
  config.stateFile = path.join(os.tmpdir(), `azzurro-unit-${Date.now()}-${Math.random()}.json`);
  config.preassignWindowMinutes = 60;
  const store = new HotelStateStore(config);
  store.hotelMinutes = 10 * 60;
  return { store, config };
}

test("allocator reserves floor 1 for step_free guest and puts quiet guest upstairs", () => {
  const { store, config } = makeStore();
  store.applyBookingsSnapshot([
    { booking_id: "A", guest: "Step Free", room_type: "single", step_free: true, arrival_time: "10:15", comment: "" },
    { booking_id: "B", guest: "Quiet Guest", room_type: "single", step_free: false, arrival_time: "10:15", comment: "Quiet room, not ground floor." },
    { booking_id: "C", guest: "Family Guest", room_type: "family", step_free: false, arrival_time: "10:15", comment: "" },
  ]);
  const plan = computeRoomAssignments(store, config);
  const byId = Object.fromEntries(plan.actions.map((a) => [a.booking_id, a.room]));
  assert.ok(byId.A.startsWith("1"), `Expected floor 1 for step_free, got ${byId.A}`);
  assert.ok(!byId.B.startsWith("1"), `Expected upper floor for quiet guest, got ${byId.B}`);
  assert.ok(byId.C.endsWith("5"), `Expected family room (x05) for family booking, got ${byId.C}`);
});

test("allocator evacuates in-house guests from blocked floor without moving other guests", () => {
  const { store, config } = makeStore();
  store.rooms["305"].occupied_by = "G1";
  store.rooms["204"].occupied_by = "G2";
  store.applyBookingsSnapshot([
    { booking_id: "G1", guest: "Floor 3 Family", room_type: "family", status: "in_house", room: 305 },
    { booking_id: "G2", guest: "Floor 2 Stay", room_type: "double", status: "in_house", room: 204 },
  ]);
  store.rules.blockedFloors["3"] = { reason: "water leak", evacuate: true, untilMinutes: null };

  const plan = computeRoomAssignments(store, config);
  assert.equal(plan.evacuations.length, 1);
  assert.equal(plan.evacuations[0].booking_id, "G1");
  assert.ok(!plan.evacuations[0].toRoom.startsWith("3"));
  assert.ok(plan.evacuations[0].toRoom.endsWith("5"));
  assert.ok(!plan.actions.some((a) => a.booking_id === "G2"));
});

test("cleaner scheduler NEVER enters occupied rooms and respects 2-cleaner cap", () => {
  const { store, config } = makeStore();
  store.rooms["101"].clean = false;
  store.rooms["101"].dirtySince = 9 * 60;
  store.rooms["101"].occupied_by = "B999"; // OCCUPIED!

  store.rooms["102"].clean = false;
  store.rooms["102"].dirtySince = 7 * 60; // approaching SLA!

  store.rooms["103"].clean = false;
  store.rooms["103"].dirtySince = 9 * 60 + 30;

  store.rooms["104"].clean = false;
  store.rooms["104"].dirtySince = 9 * 60 + 45;

  const dispatches = planCleanDispatches(store, config);
  assert.equal(dispatches.length, 2);
  assert.ok(!dispatches.some((d) => d.room === "101"));
  assert.equal(dispatches[0].room, "102");
});

test("repair scheduler prioritizes safety urgency and caps at 1 active repair", () => {
  const { store, config } = makeStore();
  store.markRepairRequested("201", { reason: "loose lamp", urgency: "normal", requestedAt: 9 * 60 });
  store.markRepairRequested("304", { reason: "sparking socket", urgency: "safety", requestedAt: 9 * 60 + 45, hazard: true });
  const dispatches = planRepairDispatches(store, config);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].room, "304");
});

test("unknown booking prefers floor 1 family room and never re-uses rejected rooms", () => {
  const { store, config } = makeStore();
  store.applyEvent({ event_id: "E1", type: "guest.arrived", occurred_at: "10:00", data: { booking_id: "BUNK1" } });
  const plan = computeRoomAssignments(store, config);
  assert.equal(plan.actions[0].room, "105");

  store.bookings.BUNK1.rejectedRooms = ["105", "104"];
  const plan2 = computeRoomAssignments(store, config);
  assert.ok(!["105", "104"].includes(plan2.actions[0].room));
});

test("allocator never reassigns a departed guest before guest.checked_out event arrives", () => {
  const { store, config } = makeStore();
  store.applyBookingsSnapshot([
    { booking_id: "B3549", guest: "Kavya Murphy", room_type: "double", status: "in_house", room: 204 },
  ]);
  store.applyRoomsSnapshot({
    rooms: [{ room: 204, floor: 2, type: "double", occupied_by: null, clean: false, cleaner_inside: false }],
  });
  const plan = computeRoomAssignments(store, config);
  assert.equal(plan.actions.length, 0);
});

test("Run 4 regression: unconstrained guests prefer Floor 2 over Floors 3-4 so late 'floor 3+' guests fit", () => {
  const { store, config } = makeStore();
  // Occupy 203, 404, 405; leave 204, 303, 304, 403 open (mirrors Run 4!)
  store.rooms["203"].occupied_by = "OCC1";
  store.rooms["404"].occupied_by = "OCC2";
  store.rooms["405"].occupied_by = "OCC3";
  store.applyBookingsSnapshot([
    { booking_id: "U1", guest: "Unconstrained One", room_type: "double", arrival_time: "10:15", comment: "" },
    { booking_id: "U2", guest: "Unconstrained Two", room_type: "double", arrival_time: "10:20", comment: "" },
  ]);
  const plan1 = computeRoomAssignments(store, config);
  const assigned = Object.fromEntries(plan1.actions.map((a) => [a.booking_id, a.room]));
  assert.ok(assigned.U1.startsWith("2") || assigned.U2.startsWith("2"), `Expected one unconstrained guest on floor 2, got ${JSON.stringify(assigned)}`);
  assert.ok(!Object.values(assigned).includes("403"), `Expected 403 on floor 4 to remain open, got ${JSON.stringify(assigned)}`);
});

test("Run 5 regression: double bookings with children:1 do not steal floor-1 family room 105", () => {
  const { store, config } = makeStore();
  // Mirror Run 5: 101/102/205 occupied; 103, 104, 105, 405 free
  store.rooms["101"].occupied_by = "B7205";
  store.rooms["102"].occupied_by = "B7143";
  store.rooms["205"].occupied_by = "B7137";
  store.applyBookingsSnapshot([
    { booking_id: "B7203", guest: "Quentin Usman", room_type: "double", children: 1, step_free: false, arrival_time: "10:15", comment: "My father uses a wheelchair." },
    { booking_id: "B7244", guest: "Bella Nguyen", room_type: "double", children: 1, step_free: true, arrival_time: "10:20", comment: "Second visit, we loved it last time." },
    { booking_id: "B7253", guest: "Grace Rossi", room_type: "family", children: 3, step_free: false, arrival_time: "18:30", comment: "I am scared of heights, nothing above the second floor please." },
  ]);
  const plan = computeRoomAssignments(store, config);
  const byId = Object.fromEntries(plan.actions.map((a) => [a.booking_id, a.room]));
  assert.ok(["103", "104"].includes(byId.B7203), `Expected B7203 in 103/104, got ${byId.B7203}`);
  assert.ok(["103", "104"].includes(byId.B7244), `Expected B7244 in 103/104, got ${byId.B7244}`);
});

test("Run 6 regression: single booking needing a bigger bed prefers double on floor 3/4 over family room 205", () => {
  const { store, config } = makeStore();
  // Mirror Run 6: 203/204/303/304 occupied, 205 (family) and 403/404 (double) open
  store.rooms["203"].occupied_by = "O1";
  store.rooms["204"].occupied_by = "O2";
  store.rooms["303"].occupied_by = "O3";
  store.rooms["304"].occupied_by = "O4";
  store.applyBookingsSnapshot([
    {
      booking_id: "B3168",
      guest: "Aisha Brown",
      room_type: "single",
      children: 0,
      step_free: false,
      arrival_time: "10:15",
      comment: "My sister is joining me now, so we need a bigger bed than I booked.",
    },
  ]);
  const plan = computeRoomAssignments(store, config);
  assert.ok(["403", "404"].includes(plan.actions[0].room), `Expected double 403/404 over family 205, got ${plan.actions[0].room}`);
});
