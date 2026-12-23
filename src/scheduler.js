import { ROOM_TYPE_RANK } from "./config.js";

/**
 * Plan cleaning dispatches respecting:
 * - max 2 cleaners (or notice override)
 * - NEVER send a cleaner into a room where a guest is staying (occupied_by !== null)
 * - Prioritize rooms needed by waiting guests, soon-arriving constrained guests,
 *   priority-flagged rooms, held rooms, and rooms closest to the 4-hour SLA deadline.
 */
export function planCleanDispatches(store, config) {
  const maxCleaners = store.getEffectiveMaxCleaners();
  const activeCleaners = store.getActiveCleanersCount();
  const slots = maxCleaners - activeCleaners;
  if (slots <= 0) return [];

  const now = store.hotelMinutes ?? 0;
  const activeBookings = Object.values(store.bookings).filter((b) => !b.cancelled && !b.checkedOut && !b.inHouse);
  const waitingBookings = activeBookings.filter((b) => b.waiting);
  const soonBookings = activeBookings.filter((b) => {
    const eta = b.expected_arrival_minutes ?? b.arrival_minutes;
    return !b.waiting && eta !== null && eta - now <= 150 && eta - now >= -30;
  });

  const candidates = Object.values(store.rooms).filter((r) => {
    if (r.clean) return false;
    if (r.cleaner_inside) return false;
    // STRICT RULE: never send a cleaner into an occupied room!
    if (r.occupied_by !== null) return false;
    // Respect explicit staff-safety closures (gas, fire, fumigation, "do not enter")
    if (store.isRoomNoCleaners(r.room) && !r.priorityClean) return false;
    // Avoid overlapping cleaner and repair person unless SLA is critical (< 45 min left)
    const remaining = r.dirtySince !== null ? r.dirtySince + config.cleanSlaMinutes - now : config.cleanSlaMinutes;
    if (r.repairInProgress && remaining > 45) return false;
    return true;
  });

  if (candidates.length === 0) return [];

  const scored = candidates.map((r) => {
    const dirtySince = r.dirtySince ?? now;
    const remaining = dirtySince + config.cleanSlaMinutes - now;
    let urgency = 0;
    const reasons = [];

    // 1. A waiting guest could use this room immediately!
    const matchesWaiting = waitingBookings.some((b) => {
      const minRank = b.constraints?.minRoomRank || ROOM_TYPE_RANK[b.room_type] || 1;
      const stepOk = !(b.step_free || b.constraints?.requireFloor1) || r.floor === 1;
      return r.rank >= minRank && stepOk;
    });
    if (matchesWaiting) {
      urgency += 5000;
      reasons.push("waiting guest needs room");
    }

    // 2. Explicit priority clean (from notice or manual override)
    if (r.priorityClean) {
      urgency += 3000;
      reasons.push("priority clean");
    }

    // 3. Approaching 4-hour SLA deadline!
    if (remaining <= 60) {
      urgency += 4000 + (60 - remaining) * 20;
      reasons.push(`SLA critical (${Math.max(0, remaining)}m left)`);
    } else if (remaining <= 120) {
      urgency += 1800 + (120 - remaining) * 10;
      reasons.push(`SLA soon (${remaining}m left)`);
    } else {
      urgency += Math.max(0, config.cleanSlaMinutes - remaining) * 2;
    }

    // 4. Held room (VIP/group reserve) should be cleaned cleanly before notice deadline
    if (store.isRoomHeld(r.room)) {
      urgency += 900;
      reasons.push("held room");
    }

    // 5. Soon-arriving guest needs this floor / room type (skip blocked rooms)
    const isBlocked = store.isRoomBlocked(r.room);
    if (isBlocked && remaining > 90) {
      urgency -= 300;
      reasons.push("blocked floor/room (lower priority until SLA)");
    } else if (!isBlocked) {
      const matchesSoon = soonBookings.some((b) => {
        const minRank = b.constraints?.minRoomRank || ROOM_TYPE_RANK[b.room_type] || 1;
        const stepOk = !(b.step_free || b.constraints?.requireFloor1) || r.floor === 1;
        return r.rank >= minRank && stepOk;
      });
      if (matchesSoon) {
        urgency += 600;
        if (r.floor === 1) urgency += 250; // floor 1 is scarce!
        if (r.rank >= 3) urgency += 200;   // family rooms are scarce!
        reasons.push("upcoming arrival");
      }
    }

    return {
      room: r.room,
      urgency,
      remaining,
      reason: reasons.join(", ") || `dirty for ${Math.max(0, now - dirtySince)}m`,
    };
  });

  scored.sort((a, b) => {
    if (b.urgency !== a.urgency) return b.urgency - a.urgency;
    return a.remaining - b.remaining;
  });

  return scored.slice(0, slots);
}

/**
 * Plan repair dispatches respecting:
 * - max 1 repair person (or notice override)
 * - 45-min duration, 2-hour SLA
 * - Prioritize safety hazards, then earliest deadline, then occupied/needed rooms.
 */
export function planRepairDispatches(store, config) {
  const maxRepairers = store.getEffectiveMaxRepairers();
  const activeRepairers = store.getActiveRepairersCount();
  const slots = maxRepairers - activeRepairers;
  if (slots <= 0) return [];

  const now = store.hotelMinutes ?? 0;

  const candidates = Object.values(store.rooms).filter((r) => {
    if (!r.repairNeeded) return false;
    if (r.repairInProgress) return false;
    return true;
  });

  if (candidates.length === 0) return [];

  const scored = candidates.map((r) => {
    const requestedAt = r.repairRequestedAt ?? now;
    const remaining = requestedAt + config.repairSlaMinutes - now;
    let urgency = 0;
    const reasons = [];

    if (r.repairUrgency === "safety" || r.hazard) {
      urgency += 5000;
      reasons.push("safety hazard");
    }
    if (r.priorityRepair) {
      urgency += 3000;
      reasons.push("priority repair");
    }
    if (remaining <= 45) {
      urgency += 4000 + (45 - remaining) * 25;
      reasons.push(`SLA critical (${Math.max(0, remaining)}m left)`);
    } else {
      urgency += Math.max(0, config.repairSlaMinutes - remaining) * 10;
    }
    if (r.occupied_by) {
      urgency += 500;
      reasons.push("occupied room");
    }

    return {
      room: r.room,
      urgency,
      remaining,
      reason: reasons.join(", ") || r.repairReason || "reported defect",
    };
  });

  scored.sort((a, b) => {
    if (b.urgency !== a.urgency) return b.urgency - a.urgency;
    return a.remaining - b.remaining;
  });

  return scored.slice(0, slots);
}
