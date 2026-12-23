import { ROOM_BY_ID, ROOM_TYPE_RANK } from "./config.js";
import { parseBookingConstraints, resolveLinkedBookings } from "./constraints.js";

const BIG_INFEASIBLE = 1e6;

/**
 * Compute optimal room assignments using Minimum-Cost Matching (Hungarian algorithm)
 * followed by a pairwise swap pass for linked-booking constraints (adjacent / same floor).
 *
 * Returns {
 *   planned: Map<bookingId, roomId>,
 *   actions: Array<{ booking_id, room, isMove, reason, score }>,
 *   evacuations: Array<{ booking_id, fromRoom, toRoom, reason }>,
 *   warnings: Array<string>
 * }
 */
export function computeRoomAssignments(store, config) {
  const now = store.hotelMinutes ?? 0;
  const allRooms = Object.values(store.rooms);
  const allBookings = Object.values(store.bookings);
  const warnings = [];

  // Ensure constraints are computed
  for (const b of allBookings) {
    if (!b.cancelled && !b.checkedOut && !b.constraints) {
      b.constraints = parseBookingConstraints(b, allBookings);
    }
  }

  // Track rooms currently occupied by non-evacuating in-house guests
  const lockedRooms = new Set();
  const evacuatingGuests = [];
  const inHouseByBooking = new Map();

  for (const r of allRooms) {
    if (!r.occupied_by) continue;
    const b = store.bookings[r.occupied_by];
    const mustEvacuate =
      store.isRoomEvacuate(r.room) ||
      (store.rules.elevatorOutage?.active &&
        r.floor > 1 &&
        Boolean(b?.step_free || b?.constraints?.requireFloor1));

    if (mustEvacuate && b && !b.cancelled && !b.checkedOut) {
      evacuatingGuests.push({ booking: b, fromRoom: r.room });
    } else {
      lockedRooms.add(r.room);
      if (b) inHouseByBooking.set(b.booking_id, r.room);
    }
  }

  // Build available clean/free/unblocked rooms pool for immediate assignments
  const immediatePool = allRooms.filter((r) => {
    if (lockedRooms.has(r.room)) return false;
    if (r.occupied_by && !evacuatingGuests.some((e) => e.fromRoom === r.room)) return false;
    if (store.isRoomBlocked(r.room)) return false;
    if (!r.clean) return false;
    if (r.hazard) return false;
    // Avoid assigning above elevator limit for new guests
    return true;
  });

  // Also exclude held rooms unless there is a shortage
  const nonHeldImmediatePool = immediatePool.filter((r) => !store.isRoomHeld(r.room));

  // Eligible bookings needing an immediate/near-term decision:
  // 1) Evacuating in-house guests (HIGHEST priority)
  // 2) Arrived waiting guests (HIGHEST priority — leave after 30 hotel minutes!)
  // 3) Unarrived bookings within preassignWindowMinutes (default 60 min)
  // 4) Unarrived bookings already assigned an UNSUITABLE / blocked / dirty room (re-fix before arrival!)
  const evacIds = new Set(evacuatingGuests.map((e) => e.booking.booking_id));
  const activeUpcoming = allBookings.filter((b) => {
    if (b.cancelled || b.checkedOut) return false;
    if (b.inHouse && !evacIds.has(b.booking_id)) return false;
    // Skip guests who were ALREADY in house and just vacated before guest.checked_out arrived!
    if (b.wasInHouse && !b.waiting && !evacIds.has(b.booking_id)) return false;
    if (lockedRooms.has(b.room) && inHouseByBooking.get(b.booking_id) === b.room) return false;
    return true;
  });

  // Priority group 1: evacuating + arrived waiting guests
  const urgentBookings = activeUpcoming.filter((b) => evacIds.has(b.booking_id) || b.waiting);

  // Priority group 2: arriving soon OR currently holding a bad pre-assignment
  const soonBookings = activeUpcoming.filter((b) => {
    if (urgentBookings.includes(b)) return false;
    const eta = b.expected_arrival_minutes ?? b.arrival_minutes;
    const arrivesSoon = eta !== null ? eta - now <= config.preassignWindowMinutes : false;
    const hasBadCurrentRoom = b.room ? !isCurrentAssignmentAcceptable(b, store.rooms[b.room], store) : false;
    return arrivesSoon || hasBadCurrentRoom;
  });

  // Priority group 3: later bookings (used for soft reservation planning so we don't starve floor 1 or family rooms!)
  const laterBookings = activeUpcoming.filter(
    (b) => !urgentBookings.includes(b) && !soonBookings.includes(b)
  );

  // Compute reserved quotas (holdQuotas from notices)
  const quotaReservations = computeHoldQuotaSet(store, nonHeldImmediatePool);

  // Step A: Match urgent + soon + later bookings conceptually across ALL non-locked, non-blocked rooms
  // so that e.g. a single non-step-free guest arriving now doesn't consume the last floor-1 room if a
  // step-free guest arrives in 20 minutes!
  const planningPool = allRooms.filter((r) => {
    if (lockedRooms.has(r.room)) return false;
    if (store.isRoomBlocked(r.room)) return false;
    if (store.isRoomHeld(r.room)) return false;
    if (r.hazard) return false;
    return true;
  });

  const allDemand = [...urgentBookings, ...soonBookings];
  const immediateRoomSet = new Set(nonHeldImmediatePool.map((r) => r.room));
  const fallbackAllCleanSet = new Set(immediatePool.map((r) => r.room));

  // Build cost matrix for urgent + soon bookings against clean available rooms (plus dirty fallback excluded from commit)
  const assignableRooms = nonHeldImmediatePool.length >= allDemand.length
    ? nonHeldImmediatePool
    : immediatePool;

  // Look across ALL upcoming bookings so floor 1, floor 2, upper floors (3-4), & family rooms stay reserved!
  const nearFutureConstrained = laterBookings.filter((b) => {
    const c = b.constraints || parseBookingConstraints(b, allBookings);
    return c.requireFloor1 || c.minRoomRank >= 3 || c.requireRoom || c.lowFloor || c.highFloor || c.topFloor || c.quiet || (c.avoidFloors || []).includes(2);
  });
  const futureFloor1Need = nearFutureConstrained.filter((b) => b.constraints?.requireFloor1).length;
  const futureFloor2Need = nearFutureConstrained.filter((b) => {
    const c = b.constraints;
    return c && !c.requireFloor1 && (c.lowFloor || ((c.allowedFloors || []).includes(2) && !(c.allowedFloors || []).includes(3)));
  }).length;
  const futureUpperNeed = nearFutureConstrained.filter((b) => {
    const c = b.constraints;
    return c && (c.highFloor || c.topFloor || c.quiet || (c.avoidFloors || []).includes(2));
  }).length;
  const futureFamilyNeed = nearFutureConstrained.filter((b) => (b.constraints?.minRoomRank || 1) >= 3).length;

  const availableFloor1Count = assignableRooms.filter((r) => r.floor === 1).length;
  const availableFloor2Count = assignableRooms.filter((r) => r.floor === 2).length;
  const availableUpperCount = assignableRooms.filter((r) => r.floor >= 3).length;
  const availableFamilyCount = assignableRooms.filter((r) => r.rank >= 3).length;

  // Track rooms already pre-assigned to unarrived bookings so evacuations avoid colliding with them
  const preassignedRooms = new Set(
    allBookings
      .filter((b) => !b.cancelled && !b.checkedOut && !b.inHouse && b.room)
      .map((b) => b.room)
  );

  const context = {
    store,
    now,
    allBookings,
    inHouseByBooking,
    evacIds,
    quotaReservations,
    preassignedRooms,
    scarcityFloor1: futureFloor1Need > 0 || availableFloor1Count <= 2,
    scarcityFloor2: futureFloor2Need > 0 && availableFloor2Count <= futureFloor2Need + 1,
    scarcityUpper: futureUpperNeed > 0 && availableUpperCount <= futureUpperNeed + 2,
    scarcityFamily: futureFamilyNeed > 0 && availableFamilyCount <= futureFamilyNeed + 1,
    elevatorLimit: store.rules.elevatorOutage?.active
      ? store.rules.elevatorOutage.blockNewAssignmentsAboveFloor ?? 1
      : null,
  };

  // Run Hungarian matching!
  // Wait: if we have more demand than clean rooms, prioritize urgent (evacuating + waiting) FIRST,
  // then earliest-arriving soon bookings so waiting guests never get displaced by a future arrival!
  let matchedMap = new Map();

  if (urgentBookings.length > 0) {
    const urgentResult = matchBookingsToRooms(urgentBookings, assignableRooms, context);
    for (const [bId, roomId] of urgentResult.entries()) {
      matchedMap.set(bId, roomId);
    }
    // If an urgent guest couldn't be placed and a held room IS clean & free, try held rooms as last resort
    const unplacedUrgent = urgentBookings.filter((b) => !matchedMap.has(b.booking_id));
    if (unplacedUrgent.length > 0) {
      const remainingAllClean = immediatePool.filter((r) => !new Set(matchedMap.values()).has(r.room));
      const emergencyRes = matchBookingsToRooms(unplacedUrgent, remainingAllClean, context);
      for (const [bId, roomId] of emergencyRes.entries()) {
        matchedMap.set(bId, roomId);
        if (store.isRoomHeld(roomId)) {
          warnings.push(`Assigned held room ${roomId} to urgent guest ${bId} because no other suitable room was clean/free.`);
        }
      }
    }
  }

  // Match soon bookings using remaining clean non-held rooms
  if (soonBookings.length > 0) {
    const usedRooms = new Set(matchedMap.values());
    const remainingForSoon = assignableRooms.filter((r) => !usedRooms.has(r.room));
    // Anti-churn: don't pre-assign a soon booking if it's already in a clean acceptable room in remainingForSoon
    const soonResult = matchBookingsToRooms(soonBookings, remainingForSoon, context);
    for (const [bId, roomId] of soonResult.entries()) {
      matchedMap.set(bId, roomId);
    }
  }

  // Pass 2: Pairwise swap optimization for linked bookings (adjacent / same floor / avoid)
  improveLinkedBookings(matchedMap, allDemand, assignableRooms, context);

  // Build executable actions
  const actions = [];
  const evacuations = [];
  const usedTargetRooms = new Set();

  for (const b of allDemand) {
    const chosen = matchedMap.get(b.booking_id);
    if (!chosen) {
      if (evacIds.has(b.booking_id)) {
        warnings.push(`No suitable clean free room available to evacuate ${b.guest} (${b.booking_id}) from ${b.room}!`);
      } else if (b.waiting) {
        const dirtyCandidate = planningPool.find((r) => !r.clean && isHardSuitable(b, r, context));
        if (dirtyCandidate) {
          warnings.push(`Guest ${b.guest} (${b.booking_id}) is waiting; suitable room ${dirtyCandidate.room} is dirty — prioritize cleaning.`);
        } else {
          warnings.push(`Guest ${b.guest} (${b.booking_id}) is waiting and NO suitable room is free!`);
        }
      }
      continue;
    }

    // Never assign same room twice
    if (usedTargetRooms.has(chosen)) continue;
    usedTargetRooms.add(chosen);

    const isEvac = evacIds.has(b.booking_id);
    if (!isEvac && !immediateRoomSet.has(chosen) && !fallbackAllCleanSet.has(chosen)) continue;

    // Skip if booking is already assigned to this exact room AND it hasn't been rejected
    if (b.room === chosen && !b.waiting) continue;
    if (b.room === chosen && b.waiting) {
      // Wait up to 4 hotel minutes for /rooms to confirm seating before treating it as rejected
      if (b.assignedByAgent && b.assignedAtMinutes !== null && now - b.assignedAtMinutes < 4) {
        continue;
      }
    }

    const isMove = Boolean(b.inHouse && b.room && b.room !== chosen);
    const reason = isEvac
      ? `Evacuate from ${b.room} to ${chosen}`
      : b.waiting
        ? `Waiting guest seated in ${chosen}`
        : b.room && b.room !== chosen
          ? `Reassign from unsuitable/unavailable ${b.room} to ${chosen}`
          : `Pre-assign arriving guest to ${chosen}`;

    actions.push({
      booking_id: b.booking_id,
      guest: b.guest,
      fromRoom: b.room || null,
      room: chosen,
      isMove,
      isEvac,
      reason,
      priority: isEvac ? 1 : b.waiting ? 2 : 3,
    });

    if (isEvac) {
      evacuations.push({
        booking_id: b.booking_id,
        fromRoom: b.room,
        toRoom: chosen,
        reason,
      });
    }
  }

  // Sort actions: evacuations first, then waiting guests, then pre-assignments
  actions.sort((a, b) => a.priority - b.priority);

  return { planned: matchedMap, actions, evacuations, warnings };
}

function isHardSuitable(booking, room, context) {
  if (!room) return false;
  const c = booking.constraints || parseBookingConstraints(booking, context.allBookings);
  const rank = ROOM_TYPE_RANK[room.type] || room.rank || 1;
  const minRank = c.minRoomRank || ROOM_TYPE_RANK[booking.room_type] || 1;

  if (booking.rejectedRooms && booking.rejectedRooms.includes(room.room)) return false;
  if (rank < minRank) return false;
  if ((booking.step_free || c.requireFloor1) && room.floor !== 1) return false;
  if (c.requireRoom && room.room !== c.requireRoom) return false;
  if (c.avoidRooms && c.avoidRooms.includes(room.room)) return false;
  if (context.store.isRoomBlocked(room.room)) return false;
  return true;
}

function isCurrentAssignmentAcceptable(booking, room, store) {
  if (!room) return false;
  if (store.isRoomBlocked(room.room)) return false;
  if (store.isRoomHeld(room.room)) return false;
  if (room.hazard) return false;
  if (room.occupied_by && room.occupied_by !== booking.booking_id) return false;
  if (!room.clean && !room.cleaner_inside) return false;
  if (store.rules.elevatorOutage?.active && !booking.inHouse) {
    const limit = store.rules.elevatorOutage.blockNewAssignmentsAboveFloor ?? 1;
    if (room.floor > limit) return false;
  }
  const c = booking.constraints || { minRoomRank: ROOM_TYPE_RANK[booking.room_type] || 1 };
  if (room.rank < (c.minRoomRank || 1)) return false;
  if ((booking.step_free || c.requireFloor1) && room.floor !== 1) return false;
  if (c.avoidFloors && c.avoidFloors.includes(room.floor)) return false;
  if (c.avoidRooms && c.avoidRooms.includes(room.room)) return false;
  if (c.requireRoom && room.room !== c.requireRoom) return false;
  if (c.allowedFloors && !c.allowedFloors.includes(room.floor)) return false;
  return true;
}

function computeHoldQuotaSet(store, pool) {
  const reserved = new Set();
  for (const q of store.rules.holdQuotas || []) {
    let needed = Number(q.count || 0);
    if (needed <= 0) continue;
    const minRank = q.roomType && q.roomType !== "any" ? ROOM_TYPE_RANK[q.roomType] || 1 : 1;
    const candidates = pool
      .filter((r) => !reserved.has(r.room))
      .filter((r) => (q.roomType === "any" ? true : r.type === q.roomType || r.rank >= minRank))
      .filter((r) => (!q.floors?.length ? true : q.floors.includes(r.floor)))
      // Prefer exact type and higher floors so floor 1 stays free for step_free!
      .sort((a, b) => {
        const aExact = q.roomType === "any" || a.type === q.roomType ? 0 : 1;
        const bExact = q.roomType === "any" || b.type === q.roomType ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return b.floor - a.floor;
      });
    for (const r of candidates) {
      if (needed <= 0) break;
      reserved.add(r.room);
      needed -= 1;
    }
  }
  return reserved;
}

/**
 * Score pairing (booking, room) — LOWER cost is BETTER.
 */
function scorePair(booking, room, context) {
  const c = booking.constraints || parseBookingConstraints(booking, context.allBookings);
  const rank = room.rank || ROOM_TYPE_RANK[room.type] || 1;
  const minRank = c.minRoomRank || ROOM_TYPE_RANK[booking.room_type] || 1;

  // Hard reject any room that the hotel server already refused for this guest
  if (booking.rejectedRooms && booking.rejectedRooms.includes(room.room)) return BIG_INFEASIBLE;

  // Hard constraint: room must be big enough
  if (rank < minRank) return BIG_INFEASIBLE;
  // Hard constraint: step_free or explicit floor 1 requirement
  if ((booking.step_free || c.requireFloor1) && room.floor !== 1) return BIG_INFEASIBLE;
  // Hard constraint: avoid room blocked by elevator outage? Only soft-hard (very high cost so we never leave someone homeless if all lower floors full!)
  let cost = 0;

  // Defensive rule for UNKNOWN bookings (profile missing because /bookings lagged/truncated):
  // Prefer floor 1 (satisfies wheelchair/low-floor) and LARGER room (family > double > single)
  // so an un-synced guest is never rejected as too small or wrong floor!
  if (booking.roomTypeKnown === false || booking.profileKnown === false) {
    if (rank === 3) cost -= 240;
    else if (rank === 2) cost -= 140;
    else cost += 260;
    if (room.floor === 1) cost -= 180;
    else if (room.floor === 2) cost -= 80;
    else cost += 120 * (room.floor - 2);
  }

  if (context.elevatorLimit !== null && room.floor > context.elevatorLimit && !context.evacIds.has(booking.booking_id)) {
    cost += 2000;
  }

  // Explicit strict room requirement
  if (c.requireRoom && room.room !== c.requireRoom) {
    cost += 1500;
  }
  if (c.preferRoom && room.room === c.preferRoom) {
    cost -= 300;
  }

  // Avoid specific rooms
  if (c.avoidRooms && c.avoidRooms.includes(room.room)) {
    cost += 1200;
  }

  // Allowed floors (strict comment like "only floor 3")
  if (c.allowedFloors && c.allowedFloors.length > 0 && !c.allowedFloors.includes(room.floor)) {
    cost += 1000;
  }

  // Avoid floors ("not ground floor", "not floor 4")
  if (c.avoidFloors && c.avoidFloors.includes(room.floor)) {
    cost += 750;
  }

  // Preferred floors
  if (c.preferredFloors && c.preferredFloors.length > 0) {
    const idx = c.preferredFloors.indexOf(room.floor);
    if (idx === 0) cost -= 180;
    else if (idx > 0) cost -= 100;
    else cost += 140;
  }

  // Top / High / Low floor preferences
  if (c.topFloor) {
    if (room.floor === 4) cost -= 220;
    else cost += (4 - room.floor) * 140;
  } else if (c.highFloor) {
    if (room.floor >= 3) cost -= 90 + room.floor * 10;
    else cost += (3 - room.floor) * 150;
  } else if (c.lowFloor && !c.requireFloor1) {
    if (room.floor <= 2) cost -= 80;
    else cost += (room.floor - 2) * 90;
  }

  // Quiet preference: avoid floor 1 (street/lobby), avoid noisy floors, prefer higher floors and far end (unit 3-5)
  if (c.quiet) {
    if (context.store.isRoomNoisy(room.room)) cost += 500;
    if (room.floor === 1) cost += 260;
    else if (room.floor === 2) cost += 60;
    else if (room.floor === 3) cost -= 40;
    else if (room.floor === 4) cost -= 90;
    // Slight preference away from room x01 (near stairs/lift heuristic)
    if (room.unit === 1) cost += 90;
    else if (room.unit === 2) cost += 30;
    else if (room.unit >= 4) cost -= 25;
  }

  if (c.awayFromLiftOrStairs) {
    if (room.unit === 1) cost += 220;
    else if (room.unit === 2) cost += 80;
    else cost -= 60;
  }

  // Room size efficiency: preserve double and especially family rooms for KNOWN bookings!
  const rankDiff = rank - minRank;
  if (booking.roomTypeKnown === false || booking.profileKnown === false) {
    // Already rewarded larger rooms above; skip upgrade penalty
  } else if (c.preferFamily && rank >= 3) {
    cost -= 160;
  } else if (c.preferDouble && rank === 2) {
    // Exact double match for "bigger bed / larger room" single bookings — do NOT favor family rooms!
    cost -= 80;
  } else {
    // Penalize unnecessary upgrades; strongly protect the 4 scarce family rooms (x05)
    // so non-family guests prefer double rooms on floors 2-4 before ever touching a family room.
    if (rank === 3 && minRank < 3) {
      cost += context.scarcityFamily ? 320 : 240;
    } else if (rankDiff === 1) {
      cost += 90;
    } else if (rankDiff === 2) {
      cost += 260;
    }
  }

  // Evacuations strongly prefer completely unassigned clean rooms over rooms pre-assigned to arriving guests
  if (context.evacIds.has(booking.booking_id) && context.preassignedRooms?.has(room.room)) {
    cost += 550;
  }

  // Preserve Floor 1 for step_free guests ALWAYS (even before a step_free guest books!)
  if (booking.profileKnown !== false && !booking.step_free && !c.requireFloor1 && !c.lowFloor && room.floor === 1) {
    cost += context.scarcityFloor1 ? 520 : 450;
  }

  // Reserve Floors 3 & 4 for quiet / high-floor / top-floor / "floor 3+" guests (even before they book!)
  // Unconstrained guests fill Floor 2 first -> then Floor 3 -> then Floor 4 -> Floor 1 strictly last.
  // If a known future low-floor guest needs Floor 2, flip preference to spare Floor 2 for them.
  const isUnconstrainedFloor =
    booking.profileKnown !== false &&
    !booking.step_free &&
    !c.requireFloor1 &&
    !c.lowFloor &&
    !c.highFloor &&
    !c.topFloor &&
    !c.quiet &&
    (!c.preferredFloors || c.preferredFloors.length === 0) &&
    (!c.allowedFloors || c.allowedFloors.length === 0) &&
    (!c.avoidFloors || c.avoidFloors.length === 0);

  if (isUnconstrainedFloor) {
    if (context.scarcityFloor2 && !context.scarcityUpper) {
      if (room.floor === 2) cost += 260;
      else if (room.floor === 3) cost += 0;
      else if (room.floor === 4) cost += 60;
    } else {
      if (room.floor === 2) cost += 0;
      else if (room.floor === 3) cost += context.scarcityUpper ? 220 : 120;
      else if (room.floor === 4) cost += context.scarcityUpper ? 280 : 180;
    }
  }

  // Slight preference against consuming quota-reserved rooms
  if (context.quotaReservations.has(room.room)) {
    cost += 420;
  }

  // Repair needed (non-hazard): avoid putting new guests into broken rooms when healthy ones exist!
  if (room.repairNeeded) {
    cost += room.repairInProgress ? 280 : 350;
  }

  // Linked to already in-house guests!
  const linked = resolveLinkedBookings(c, booking, context.allBookings);
  for (const adjId of linked.adjacentBookingIds) {
    const otherRoom = context.inHouseByBooking.get(adjId);
    if (otherRoom && ROOM_BY_ID[otherRoom]) {
      const o = ROOM_BY_ID[otherRoom];
      if (o.floor === room.floor && Math.abs(o.unit - room.unit) === 1) cost -= 400;
      else if (o.floor === room.floor) cost -= 120;
      else cost += 280;
    }
  }
  for (const sfId of linked.sameFloorBookingIds) {
    const otherRoom = context.inHouseByBooking.get(sfId);
    if (otherRoom && ROOM_BY_ID[otherRoom]) {
      if (ROOM_BY_ID[otherRoom].floor === room.floor) cost -= 220;
      else cost += 200;
    }
  }
  for (const avId of linked.avoidBookingIds) {
    const otherRoom = context.inHouseByBooking.get(avId);
    if (otherRoom && ROOM_BY_ID[otherRoom]) {
      if (ROOM_BY_ID[otherRoom].floor === room.floor && Math.abs(ROOM_BY_ID[otherRoom].unit - room.unit) <= 1) cost += 500;
      else if (ROOM_BY_ID[otherRoom].floor === room.floor) cost += 120;
    }
  }

  // Anti-churn inertia: strongly reward staying in the booking's already-assigned room if it's still good!
  if (booking.room === room.room && !context.evacIds.has(booking.booking_id) && !(booking.rejectedRooms || []).includes(room.room)) {
    cost -= 240;
  }

  // Deterministic tie-breaker: keep higher-unit ordering clean without biasing unconstrained guests to floor 4!
  cost += (5 - room.unit) * 0.5;

  return cost;
}

/**
 * Hungarian algorithm for rectangular min-cost assignment (rows = bookings, cols = rooms).
 * Pads with dummy infeasible columns so unassignable bookings cleanly leave rooms for assignable ones.
 */
function matchBookingsToRooms(bookings, rooms, context) {
  const result = new Map();
  if (bookings.length === 0 || rooms.length === 0) return result;

  const nRows = bookings.length;
  const nCols = rooms.length;
  const size = Math.max(nRows, nCols);

  // Build cost matrix; rows >= nRows are dummy (cost 0); unmatched real bookings get BIG_INFEASIBLE + 50000
  const UNMATCHED_COST = BIG_INFEASIBLE + 50000;
  const matrix = Array.from({ length: size }, (_, i) =>
    Array.from({ length: size }, (_, j) => {
      if (i >= nRows) return 0;
      if (j >= nCols) return UNMATCHED_COST;
      return scorePair(bookings[i], rooms[j], context);
    })
  );

  // Classic O(n^3) Hungarian algorithm (1-indexed)
  const u = new Float64Array(size + 1);
  const v = new Float64Array(size + 1);
  const p = new Int32Array(size + 1);
  const way = new Int32Array(size + 1);

  for (let i = 1; i <= size; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(size + 1).fill(Infinity);
    const used = new Uint8Array(size + 1);

    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;

      for (let j = 1; j <= size; j++) {
        if (!used[j]) {
          const cur = matrix[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }

      for (let j = 0; j <= size; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  for (let j = 1; j <= nCols; j++) {
    const i = p[j];
    if (i >= 1 && i <= nRows) {
      const cost = matrix[i - 1][j - 1];
      if (cost < BIG_INFEASIBLE) {
        result.set(bookings[i - 1].booking_id, rooms[j - 1].room);
      }
    }
  }

  return result;
}

/**
 * 2-opt swap pass to satisfy linked booking constraints (adjacent / same floor / avoid)
 * between two bookings being assigned in the same batch.
 */
function improveLinkedBookings(matchedMap, bookings, rooms, context) {
  const byId = new Map(bookings.map((b) => [b.booking_id, b]));
  const roomById = new Map(rooms.map((r) => [r.room, r]));
  const links = [];

  for (const b of bookings) {
    const c = b.constraints || parseBookingConstraints(b, context.allBookings);
    const resolved = resolveLinkedBookings(c, b, context.allBookings);
    for (const otherId of resolved.adjacentBookingIds) {
      if (byId.has(otherId)) links.push({ a: b.booking_id, b: otherId, type: "adjacent" });
    }
    for (const otherId of resolved.sameFloorBookingIds) {
      if (byId.has(otherId) && !resolved.adjacentBookingIds.includes(otherId)) {
        links.push({ a: b.booking_id, b: otherId, type: "same_floor" });
      }
    }
    for (const otherId of resolved.avoidBookingIds) {
      if (byId.has(otherId)) links.push({ a: b.booking_id, b: otherId, type: "avoid" });
    }
  }

  if (links.length === 0) return;

  const evalTotal = () => {
    let total = 0;
    for (const [bId, rId] of matchedMap.entries()) {
      const b = byId.get(bId);
      const r = roomById.get(rId);
      if (b && r) total += scorePair(b, r, context);
    }
    for (const link of links) {
      const ra = roomById.get(matchedMap.get(link.a));
      const rb = roomById.get(matchedMap.get(link.b));
      if (!ra || !rb) continue;
      if (link.type === "adjacent") {
        if (ra.floor === rb.floor && Math.abs(ra.unit - rb.unit) === 1) total -= 500;
        else if (ra.floor === rb.floor) total -= 150;
        else total += 350;
      } else if (link.type === "same_floor") {
        if (ra.floor === rb.floor) total -= 250;
        else total += 250;
      } else if (link.type === "avoid") {
        if (ra.floor === rb.floor && Math.abs(ra.unit - rb.unit) <= 1) total += 500;
      }
    }
    return total;
  };

  let bestScore = evalTotal();
  const ids = [...matchedMap.keys()];

  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const idA = ids[i];
        const idB = ids[j];
        const roomA = matchedMap.get(idA);
        const roomB = matchedMap.get(idB);
        if (!roomA || !roomB) continue;
        // Quick hard-suitability gate
        if (!isHardSuitable(byId.get(idA), roomById.get(roomB), context)) continue;
        if (!isHardSuitable(byId.get(idB), roomById.get(roomA), context)) continue;

        matchedMap.set(idA, roomB);
        matchedMap.set(idB, roomA);
        const nextScore = evalTotal();
        if (nextScore < bestScore - 1) {
          bestScore = nextScore;
          improved = true;
        } else {
          matchedMap.set(idA, roomA);
          matchedMap.set(idB, roomB);
        }
      }
    }
    if (!improved) break;
  }
}
