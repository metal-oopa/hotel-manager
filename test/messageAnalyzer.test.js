import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeMessageDeterministic, scrubRefundPromise } from "../src/messageAnalyzer.js";

test("sparking socket + refund triggers safety, room_problem, refund, escalate, and repair", () => {
  const res = analyzeMessageDeterministic(
    { message_id: "M1", text: "The wall socket near the bed is sparking and smelling of smoke! I want a full refund immediately!" },
    { booking_id: "B1", guest: "David Grant", room: "204" },
    9 * 60 + 10
  );
  assert.ok(res.topics.includes("room_problem"));
  assert.ok(res.topics.includes("safety"));
  assert.ok(res.topics.includes("refund"));
  assert.equal(res.escalate, true);
  assert.equal(res.needsRepair, true);
  assert.equal(res.repairRoom, "204");
  assert.equal(res.repairUrgency, "safety");
  assert.match(res.text, /manager/i);
  assert.doesNotMatch(res.text, /we will refund|refund approved|happy to refund/i);
});

test("in-room safe jammed with negated refund is room_problem only (NOT safety, NOT escalated)", () => {
  const res = analyzeMessageDeterministic(
    { message_id: "M2", text: "The in-room safe won't open and I'm not asking for a refund, I just need someone to fix it." },
    { booking_id: "B2", guest: "Clara Vance", room: "304" },
    10 * 60
  );
  assert.deepEqual(res.topics, ["room_problem"]);
  assert.equal(res.escalate, false);
  assert.equal(res.needsRepair, true);
  assert.equal(res.repairRoom, "304");
});

test("noise, late arrival, early checkin, lost property, question classify without escalating", () => {
  const noise = analyzeMessageDeterministic({ text: "Guests upstairs are playing loud music!" }, { guest: "Ana", room: "203" }, 600);
  assert.deepEqual(noise.topics, ["noise"]);
  assert.equal(noise.escalate, false);
  assert.equal(noise.needsRepair, false);

  const late = analyzeMessageDeterministic({ text: "My flight is delayed, arriving late around 19:30." }, { guest: "Ben" }, 600);
  assert.deepEqual(late.topics, ["late_arrival"]);
  assert.equal(late.escalate, false);
  assert.equal(late.expectedArrivalMinutes, 19 * 60 + 30);

  const lost = analyzeMessageDeterministic({ text: "I think I left my phone charger in the room after checkout." }, { guest: "Eva" }, 600);
  assert.deepEqual(lost.topics, ["lost_property"]);
  assert.equal(lost.escalate, false);

  const earlyAndQ = analyzeMessageDeterministic({ text: "Can I have early check-in at 11:00? What time does the front desk close?" }, { guest: "Kai" }, 540);
  assert.ok(earlyAndQ.topics.includes("early_checkin"));
  assert.ok(earlyAndQ.topics.includes("question"));
  assert.equal(earlyAndQ.escalate, false);
  assert.equal(earlyAndQ.requestedEarlyMinutes, 11 * 60);
});

test("explicit room mention overrides booking room for repairs", () => {
  const res = analyzeMessageDeterministic({ text: "The toilet in room 105 is leaking and won't flush." }, { guest: "Max", room: "201" }, 700);
  assert.equal(res.needsRepair, true);
  assert.equal(res.repairRoom, "105");
  assert.equal(res.escalate, false);
});

test("refund promise scrubber catches forbidden promises", () => {
  const bad = "We are so sorry! We will refund your stay in full right away. Thank you for telling us.";
  const cleaned = scrubRefundPromise(bad);
  assert.doesNotMatch(cleaned, /we will refund/i);
  assert.match(cleaned, /manager/i);
});
