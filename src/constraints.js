import { ROOM_BY_ID, ROOM_TYPE_RANK, normalizeRoomId, normalizeRoomType } from "./config.js";
import { callAiJson } from "./aiClient.js";

/**
 * Extract hard and soft room-assignment constraints from a booking's fields and comment text.
 * Deterministic rules handle negation cleanly ("not ground floor" != "ground floor").
 */
export function parseBookingConstraints(booking, allBookings = []) {
  const comment = String(booking.comment || "").trim();
  const lower = comment.toLowerCase();
  const baseType = normalizeRoomType(booking.room_type);
  const children = Number(booking.children || 0);

  const c = {
    sourceComment: comment,
    baseType,
    minRoomRank: ROOM_TYPE_RANK[baseType] || 1,
    preferMinRank: ROOM_TYPE_RANK[baseType] || 1,
    requireFloor1: Boolean(booking.step_free),
    allowedFloors: null, // null = any, otherwise array of ints [1..4]
    preferredFloors: [],
    avoidFloors: [],
    requireRoom: null,
    preferRoom: null,
    avoidRooms: [],
    quiet: false,
    awayFromLiftOrStairs: false,
    highFloor: false,
    topFloor: false,
    lowFloor: false,
    preferFamily: false,
    preferDouble: false,
    adjacentBookingIds: [],
    adjacentNames: [],
    sameFloorBookingIds: [],
    sameFloorNames: [],
    avoidBookingIds: [],
    avoidNames: [],
    tags: [],
    notes: [],
  };

  if (booking.step_free) {
    c.notes.push("step_free (floor 1 required)");
    c.tags.push("step_free");
  }

  if (children > 0) {
    // Prefer a family room when traveling with children, without making it impossible if full
    c.preferFamily = true;
    c.preferMinRank = Math.max(c.preferMinRank, children >= 2 ? 3 : 2);
    c.notes.push(`${children} child${children > 1 ? "ren" : ""} (prefer larger room)`);
    c.tags.push("children");
  }

  if (!comment) return dedupeConstraints(c);

  // Split into clauses to scope negation accurately
  const clauses = lower
    .split(/(?<=[.!?;])|\b(?:but|however|though|although)\b/i)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    parseFloorConstraints(clause, c);
    parseRoomNumberConstraints(clause, c);
    parseAccessibilityConstraints(clause, c);
    parseSizeAndFamilyConstraints(clause, c);
    parseQuietConstraints(clause, c);
    parseProximityConstraints(clause, comment, c, booking, allBookings);
  }

  // Reconcile contradictions: explicit floor 1 requirement removes floor 1 from avoidFloors
  if (c.requireFloor1) {
    c.avoidFloors = c.avoidFloors.filter((f) => f !== 1);
    c.allowedFloors = c.allowedFloors ? c.allowedFloors.filter((f) => f === 1) : [1];
    if (c.allowedFloors.length === 0) c.allowedFloors = [1];
    c.highFloor = false;
    c.topFloor = false;
  }

  return dedupeConstraints(c);
}

function parseAccessibilityConstraints(clause, c) {
  // Negated mobility phrasing doesn't usually apply, except "no stairs" IS a floor 1 requirement!
  const needsStepFree =
    /\b(wheelchair|step[- ]?free|mobility|crutches|walker|walking frame|zimmer|bad knees?|bad hip|bad back|sore knees?|knee surgery|hip replacement|broken leg|broken ankle|ankle injury|leg injury|can'?t (?:do|use|climb|manage) (?:the )?stairs|cannot (?:do|use|climb|manage) (?:the )?stairs|unable to (?:do|use|climb|manage) (?:the )?stairs|no stairs|avoid stairs|struggles? with stairs|difficulty with stairs|disabled|accessible room|accessibility|easy access|no lift|hate[s]? lifts?|scared of lifts?|afraid of lifts?|claustrophobic in lifts?|elevator phobia|lift phobia|silla de ruedas|sin escaleras|fauteuil roulant|sans escalier|rollstuhl|keine treppen|sedia a rotelle)\b/i.test(
      clause
    ) ||
    /\b(elderly|older guest|grandmother|grandfather|grandma|grandpa|father|mother|mum|mom|dad|90 years? old|8\d years? old)\b.*\b(stairs|floor|access|walk|lift|wheelchair|mobility|knee|hip|cane|stick)\b/i.test(
      clause
    ) ||
    /\b(stroller|pushchair|buggy|pram)\b/i.test(clause);

  if (needsStepFree) {
    // Wait: stroller/pushchair strongly prefers floor 1, mobility strictly requires floor 1
    if (/\b(stroller|pushchair|buggy|pram)\b/i.test(clause) && !/\b(wheelchair|stairs|mobility|knee|crutch|walker|step[- ]?free)\b/i.test(clause)) {
      c.preferredFloors.push(1);
      c.lowFloor = true;
      c.tags.push("stroller_floor1");
      c.notes.push("stroller/pram (prefer floor 1)");
    } else {
      c.requireFloor1 = true;
      c.tags.push("mobility_floor1");
      c.notes.push("accessibility/no stairs (floor 1 required)");
    }
  }
}

function parseFloorConstraints(clause, c) {
  // Explicit avoidance: "not on ground floor", "not floor 1", "avoid floor 4", "anything except floor 1", "no ground floor"
  const avoidGround =
    /\b(?:not(?: on)?|don'?t(?: want)?|do not(?: want| put)?|no|avoid|hate|away from|except|prefer not|rather not|anything but)\b[^.;]{0,20}\b(?:the\s+)?(?:ground|first|1st|bottom|lowest|street)\s+floor\b/i.test(
      clause
    );
  if (avoidGround) {
    c.avoidFloors.push(1);
    c.notes.push("avoid floor 1");
  }

  const avoidTop =
    /\b(?:not(?: on)?|don'?t(?: want)?|do not(?: want| put)?|no|avoid|hate|away from|except|prefer not|rather not|anything but)\b[^.;]{0,20}\b(?:the\s+)?(?:top|highest|fourth|4th)\s+floor\b/i.test(
      clause
    );
  if (avoidTop) {
    c.avoidFloors.push(4);
    c.notes.push("avoid floor 4");
  }

  const avoidFloorNumRegex =
    /\b(?:not(?: on)?|don'?t(?: want)?|do not(?: want| put)?|no|avoid|except|prefer not|rather not|anything but)\b[^.;]{0,20}\bfloor\s*([1-4])\b/gi;
  let m;
  while ((m = avoidFloorNumRegex.exec(clause)) !== null) {
    const f = Number(m[1]);
    c.avoidFloors.push(f);
    c.notes.push(`avoid floor ${f}`);
  }

  const avoidOrdRegex =
    /\b(?:not(?: on)?|don'?t(?: want)?|do not(?: want| put)?|no|avoid|except|prefer not|rather not|anything but)\b[^.;]{0,20}\b(1st|first|2nd|second|3rd|third|4th|fourth)\s+floor\b/gi;
  while ((m = avoidOrdRegex.exec(clause)) !== null) {
    const f = ordinalToFloor(m[1]);
    if (f) {
      c.avoidFloors.push(f);
      c.notes.push(`avoid floor ${f}`);
    }
  }

  // Positive "above floor X" / "floor X or higher" / "higher than floor X"
  const notAboveMatch = clause.match(
    /\b(?:nothing|not|no\s+higher|don'?t\s+put\s+(?:me|us))\s+(?:above|higher\s+than)\s+(?:the\s+)?(1st|first|2nd|second|3rd|third|4th|fourth|[1-4](?:st|nd|rd|th)?)(?:\s+floor)?\b|\b(?:nothing|not)\s+above\s+floor\s*([1-3])\b/i
  );
  if (notAboveMatch) {
    const raw = notAboveMatch[1] || notAboveMatch[2];
    const maxF = Number(raw) || ordinalToFloor(raw);
    if (maxF && maxF >= 1 && maxF <= 3) {
      for (let f = maxF + 1; f <= 4; f++) c.avoidFloors.push(f);
      const allowed = [];
      for (let f = 1; f <= maxF; f++) allowed.push(f);
      c.allowedFloors = c.allowedFloors ? c.allowedFloors.filter((f) => allowed.includes(f)) : allowed;
      c.lowFloor = true;
      c.notes.push(`nothing above floor ${maxF}`);
    }
  }

  const notBelowMatch = clause.match(
    /\b(?:nothing|not|at\s+least)\s+(?:below|lower\s+than)\s+(?:the\s+)?(1st|first|2nd|second|3rd|third|4th|fourth|[2-4](?:st|nd|rd|th)?)(?:\s+floor)?\b|\b(?:nothing|not)\s+below\s+floor\s*([2-4])\b/i
  );
  if (notBelowMatch) {
    const raw = notBelowMatch[1] || notBelowMatch[2];
    const minF = Number(raw) || ordinalToFloor(raw);
    if (minF && minF >= 2 && minF <= 4) {
      for (let f = 1; f < minF; f++) c.avoidFloors.push(f);
      c.highFloor = true;
      c.notes.push(`nothing below floor ${minF}`);
    }
  }

  const aboveMatch = !notAboveMatch && clause.match(/\b(?:above|higher than)\s+(?:the\s+)?(?:floor\s*([1-3])|(1st|first|2nd|second|3rd|third)\s+floor)\b/i);
  if (aboveMatch) {
    const minF = (Number(aboveMatch[1]) || ordinalToFloor(aboveMatch[2])) + 1;
    if (minF >= 2 && minF <= 4) {
      for (let f = 1; f < minF; f++) c.avoidFloors.push(f);
      c.preferredFloors.push(4, 3);
      c.highFloor = true;
      c.notes.push(`above floor ${minF - 1}`);
    }
  }

  const orHigherMatch = clause.match(/\bfloor\s*([2-4])\s+(?:or|and)\s+(?:higher|above|up)\b|\b(2nd|second|3rd|third|4th|fourth)\s+floor\s+(?:or|and)\s+(?:higher|above|up)\b/i);
  if (orHigherMatch) {
    const minF = Number(orHigherMatch[1]) || ordinalToFloor(orHigherMatch[2]);
    for (let f = 1; f < minF; f++) c.avoidFloors.push(f);
    c.highFloor = true;
    c.notes.push(`floor ${minF} or higher`);
  }

  // Positive "below floor X" / "floor X or lower"
  const belowMatch = !notBelowMatch && clause.match(/\b(?:below|lower than)\s+(?:the\s+)?(?:floor\s*([2-4])|(2nd|second|3rd|third|4th|fourth)\s+floor)\b/i);
  if (belowMatch) {
    const maxF = (Number(belowMatch[1]) || ordinalToFloor(belowMatch[2])) - 1;
    if (maxF >= 1 && maxF <= 3) {
      for (let f = maxF + 1; f <= 4; f++) c.avoidFloors.push(f);
      c.lowFloor = true;
      c.notes.push(`below floor ${maxF + 1}`);
    }
  }

  const orLowerMatch = clause.match(/\bfloor\s*([1-3])\s+(?:or|and)\s+(?:lower|below)\b|\b(1st|first|2nd|second|3rd|third)\s+floor\s+(?:or|and)\s+(?:lower|below)\b/i);
  if (orLowerMatch) {
    const maxF = Number(orLowerMatch[1]) || ordinalToFloor(orLowerMatch[2]);
    for (let f = maxF + 1; f <= 4; f++) c.avoidFloors.push(f);
    c.lowFloor = true;
    c.notes.push(`floor ${maxF} or lower`);
  }

  // Positive "ground floor" / "bottom floor" / "first floor" (only if NOT negated nearby!)
  const mentionsGround = /\b(?:ground|bottom|street[- ]level|1st|first)\s+floor\b/i.test(clause);
  if (mentionsGround && !avoidGround) {
    const isHard = /\b(?:must|need|require|only|has to be|have to be)\b/i.test(clause) || /\bground\s+floor\b/i.test(clause);
    if (isHard) {
      c.requireFloor1 = true;
      c.notes.push("ground/floor 1 requested");
      c.tags.push("ground_floor");
    } else {
      c.preferredFloors.push(1);
      c.lowFloor = true;
      c.notes.push("prefer floor 1");
    }
  }

  // Positive "top floor" / "highest floor" / "penthouse"
  if (/\b(?:top|highest)\s+floor\b/i.test(clause) && !avoidTop) {
    c.topFloor = true;
    c.highFloor = true;
    c.preferredFloors.push(4);
    c.tags.push("top_floor");
    c.notes.push("top floor (floor 4)");
  }

  // Positive "high floor" / "upper floor" (avoid floor 1, prefer 3-4)
  if (/\b(?:high|higher|upper)\s+floor\b/i.test(clause) && !/\b(?:not|no|avoid|don'?t)\b[^.;]{0,15}\b(?:high|upper)\s+floor\b/i.test(clause)) {
    c.highFloor = true;
    c.preferredFloors.push(4, 3);
    c.avoidFloors.push(1);
    c.tags.push("high_floor");
    c.notes.push("high floor preferred");
  }

  // Positive "low floor" / "lower floor" (prefer 1-2, avoid 4)
  if (/\b(?:low|lower)\s+floor\b/i.test(clause) && !/\b(?:not|no|avoid|don'?t)\b[^.;]{0,15}\b(?:low|lower)\s+floor\b/i.test(clause)) {
    c.lowFloor = true;
    c.preferredFloors.push(1, 2);
    c.tags.push("low_floor");
    c.notes.push("low floor preferred");
  }

  // Afraid of heights -> low floor, avoid high floors (3 & 4)
  if (/\b(?:afraid of heights|scared of heights|fear of heights|vertigo|acrophobia)\b/i.test(clause)) {
    c.lowFloor = true;
    c.preferredFloors.push(1, 2);
    c.avoidFloors.push(3, 4);
    c.tags.push("fear_of_heights");
    c.notes.push("fear of heights (floors 1-2 only)");
  }

  // Explicit "floor X" or ordinal ("2nd floor", "third floor", "4th floor")
  const floorNumRegex = /\bfloor\s*([1-4])\b/gi;
  while ((m = floorNumRegex.exec(clause)) !== null) {
    const f = Number(m[1]);
    const prefix = clause.slice(Math.max(0, m.index - 24), m.index);
    if (/\b(?:not|no|avoid|except|hate|never|away from|above|below|higher than|lower than)\b/i.test(prefix)) continue;
    const isStrict = /\b(?:must|only|require|need)\b/i.test(clause);
    if (f === 1 && isStrict) c.requireFloor1 = true;
    else if (isStrict) {
      c.allowedFloors = c.allowedFloors ? [...c.allowedFloors, f] : [f];
    }
    c.preferredFloors.push(f);
    c.notes.push(`floor ${f}`);
  }

  const ordRegex = /\b(2nd|second|3rd|third|4th|fourth)\s+floor\b/gi;
  while ((m = ordRegex.exec(clause)) !== null) {
    const f = ordinalToFloor(m[1]);
    if (!f) continue;
    const prefix = clause.slice(Math.max(0, m.index - 24), m.index);
    if (/\b(?:not|no|avoid|except|hate|never|away from)\b/i.test(prefix)) continue;
    c.preferredFloors.push(f);
    if (/\b(?:must|only|require|need)\b/i.test(clause)) {
      c.allowedFloors = c.allowedFloors ? [...c.allowedFloors, f] : [f];
    }
    c.notes.push(`floor ${f}`);
  }
}

function parseRoomNumberConstraints(clause, c) {
  // Avoid room X: "not room 101", "avoid 203", "never 105"
  const avoidRegex = /\b(?:not|don'?t want|do not want|avoid|never|except|hate)\b[^.;]{0,18}\b(?:room\s*)?([1-4]0[1-5])\b/gi;
  let m;
  while ((m = avoidRegex.exec(clause)) !== null) {
    const r = normalizeRoomId(m[1]);
    if (r && ROOM_BY_ID[r]) {
      c.avoidRooms.push(r);
      c.notes.push(`avoid room ${r}`);
    }
  }

  // Positive room reference: "room 304", "same room as last time 205"
  const roomRegex = /\b(?:room|rm|#)\s*([1-4]0[1-5])\b/gi;
  while ((m = roomRegex.exec(clause)) !== null) {
    const r = normalizeRoomId(m[1]);
    if (!r || !ROOM_BY_ID[r]) continue;
    const prefix = clause.slice(Math.max(0, m.index - 24), m.index);
    if (/\b(?:not|avoid|never|except|hate|away from|next to|near|beside|close to|adjacent to)\b/i.test(prefix)) continue;
    const isStrict = /\b(?:must|only|specifically|need|require)\b/i.test(clause);
    if (isStrict) c.requireRoom = r;
    c.preferRoom = r;
    c.notes.push(`requested room ${r}`);
  }
}

function parseSizeAndFamilyConstraints(clause, c) {
  // Explicit need for family / bigger / larger room or bed ("bigger bed than I booked", "sister is joining")
  if (
    /\b(?:need|require|must have|want|prefer|upgrade to)\b[^.;]{0,24}\b(?:a\s+)?family\s+(?:room|suite|bed)\b/i.test(clause) ||
    /\b(?:cot|crib|extra bed|rollaway|toddler|infant|newborn|baby|kids|children)\b/i.test(clause)
  ) {
    c.preferFamily = true;
    const isHard = /\b(?:need|require|must have|cot|crib|extra bed|rollaway)\b/i.test(clause);
    c.preferMinRank = Math.max(c.preferMinRank, 3);
    if (isHard && c.baseType !== "family") {
      c.minRoomRank = Math.max(c.minRoomRank, Math.min(3, (ROOM_TYPE_RANK[c.baseType] || 1) + 1));
      c.tags.push("family_requested");
      c.notes.push("family/larger room required (cot/kids/space)");
    } else {
      c.notes.push("prefer family room");
    }
  } else if (
    /\b(?:need|require|must have|want|would like|upgrade(?:d)? to)\b[^.;]{0,25}\b(?:a\s+)?(?:double|queen|king|larger|bigger)\s+(?:room|bed|space)\b/i.test(clause) ||
    /\b(?:bigger|larger)\s+(?:room|bed)\s+than\s+(?:i|we)\s+booked\b/i.test(clause) ||
    /\b(?:is|are)\s+joining\s+(?:me|us)\b/i.test(clause)
  ) {
    const bumped = Math.min(3, Math.max(2, (ROOM_TYPE_RANK[c.baseType] || 1) + 1));
    c.preferDouble = true;
    c.preferMinRank = Math.max(c.preferMinRank, bumped);
    c.minRoomRank = Math.max(c.minRoomRank, bumped);
    c.tags.push("larger_room");
    c.notes.push(`larger room required (rank >= ${bumped})`);
  }
}

function parseQuietConstraints(clause, c) {
  const quietMatch =
    /\b(?:quiet|peaceful|silent|light sleeper|sensitive to noise|hate[s]? noise|night shift|sleeping during the day|day sleeper|migraine|jet ?lag|studying|exams?|important calls?|video calls?|work(?:ing)? from room|baby sleeping|napping|rest|recovering|keeps?\s+(?:me|us)\s+awake|(?:street|traffic|road)\s+noise)\b/i.test(
      clause
    ) ||
    /\b(?:away from|far from|not near|avoid)\b[^.;]{0,25}\b(?:noise|noisy|street|road|traffic|lobby|reception|entrance|bar|restaurant|stairs|stairwell|elevator|lift|pool|kitchen|service|rubbish|trash)\b/i.test(
      clause
    );

  if (quietMatch) {
    c.quiet = true;
    c.tags.push("quiet");
    c.notes.push("quiet room preferred (avoid floor 1 / noisy zones)");
    if (/\b(?:street|road|traffic|lobby|reception|entrance|bar|restaurant|kitchen)\b/i.test(clause)) {
      c.avoidFloors.push(1);
    }
    if (/\b(?:stairs|stairwell|elevator|lift)\b/i.test(clause)) {
      c.awayFromLiftOrStairs = true;
      c.notes.push("away from stairs/lift");
    }
  }
}

function parseProximityConstraints(clause, rawComment, c, booking, allBookings) {
  // Look for booking IDs referenced near proximity phrasing (e.g. "next to B-123", "with booking 45")
  const wantsAdjacent =
    /\b(?:next to|adjacent to|adjoining|side by side|connecting|right beside|beside|right next to)\b/i.test(clause);
  const wantsSameFloor =
    wantsAdjacent ||
    /\b(?:same floor as|near|close to|together with|travell?ing with|group with|with my|with our|with friend|with family|with partner|with colleague|with parents|with sister|with brother|with mum|with mom|with dad|with wife|with husband)\b/i.test(
      clause
    );
  const wantsAway = /\b(?:away from|far from|not near|not next to|separate from|avoid)\b/i.test(clause);

  if (!wantsAdjacent && !wantsSameFloor && !wantsAway) return;

  for (const other of allBookings) {
    if (!other || other.booking_id === booking.booking_id) continue;
    const otherId = String(other.booking_id || "").trim();
    const otherGuest = String(other.guest || "").trim();
    const mentionsId = otherId && otherId.length >= 2 && new RegExp(`\\b${escapeRegex(otherId)}\\b`, "i").test(rawComment);

    // Match full name or distinctive last name (length >= 4) if it appears in the comment
    let mentionsGuest = false;
    if (otherGuest) {
      if (new RegExp(`\\b${escapeRegex(otherGuest)}\\b`, "i").test(rawComment)) {
        mentionsGuest = true;
      } else {
        const parts = otherGuest.split(/\s+/).filter((p) => p.length >= 4);
        if (parts.length > 0) {
          const last = parts[parts.length - 1];
          const first = parts[0];
          // Avoid matching generic words
          if (new RegExp(`\\b${escapeRegex(last)}\\b`, "i").test(rawComment) ||
              new RegExp(`\\b${escapeRegex(first)}\\b`, "i").test(rawComment)) {
            mentionsGuest = true;
          }
        }
      }
    }

    if (mentionsId || mentionsGuest) {
      if (wantsAway && !wantsAdjacent) {
        c.avoidBookingIds.push(otherId);
        c.notes.push(`keep away from ${otherGuest || otherId}`);
      } else {
        if (wantsAdjacent) c.adjacentBookingIds.push(otherId);
        c.sameFloorBookingIds.push(otherId);
        c.tags.push("linked_booking");
        c.notes.push(`${wantsAdjacent ? "adjacent to" : "near"} ${otherGuest || otherId}`);
      }
    }
  }

  // Also store raw capitalized name hint in case the companion booking arrives later!
  const targetMatch = rawComment.match(
    /\b(?:next to|adjacent to|same floor as|near|close to|together with|travell?ing with|with my \w+|with)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/
  );
  if (targetMatch && !/^(The|My|Our|A|An|I|We|He|She|Floor|Room|No|Not|Ground|Top)$/i.test(targetMatch[1])) {
    const candidate = targetMatch[1];
    if (wantsAway && !wantsAdjacent) c.avoidNames.push(candidate);
    else if (wantsAdjacent) c.adjacentNames.push(candidate);
    else c.sameFloorNames.push(candidate);
  }
}

/**
 * Resolve linked booking names against the latest booking list (handles bookings created out of order).
 */
export function resolveLinkedBookings(constraints, booking, allBookings) {
  const result = {
    adjacentBookingIds: new Set(constraints.adjacentBookingIds || []),
    sameFloorBookingIds: new Set(constraints.sameFloorBookingIds || []),
    avoidBookingIds: new Set(constraints.avoidBookingIds || []),
  };

  const matchNames = (names, targetSet) => {
    for (const name of names || []) {
      const nl = name.toLowerCase();
      for (const other of allBookings) {
        if (!other || other.booking_id === booking.booking_id) continue;
        const g = String(other.guest || "").toLowerCase();
        if (g && (g.includes(nl) || nl.includes(g))) {
          targetSet.add(other.booking_id);
        }
      }
    }
  };

  matchNames(constraints.adjacentNames, result.adjacentBookingIds);
  matchNames(constraints.sameFloorNames, result.sameFloorBookingIds);
  matchNames(constraints.avoidNames, result.avoidBookingIds);

  for (const id of result.adjacentBookingIds) result.sameFloorBookingIds.add(id);

  return {
    adjacentBookingIds: [...result.adjacentBookingIds],
    sameFloorBookingIds: [...result.sameFloorBookingIds],
    avoidBookingIds: [...result.avoidBookingIds],
  };
}

/**
 * Optional AI enrichment for subtle/unusual booking comments.
 * Strictly merges with deterministic constraints without ever relaxing hard requirements.
 */
export async function enrichConstraintsWithAi(aiConfig, booking, baseConstraints, allBookings = []) {
  if (!aiConfig?.enabled || !booking.comment) return baseConstraints;

  const companions = allBookings
    .filter((b) => b.booking_id !== booking.booking_id)
    .slice(0, 40)
    .map((b) => `${b.booking_id}: ${b.guest}`)
    .join(", ");

  const res = await callAiJson(aiConfig, {
    systemPrompt: `You extract room constraints for a 20-room hotel (floors 1-4; rooms x01/x02=single, x03/x04=double, x05=family; floor 1 is step-free).
Return strict JSON with keys:
requireFloor1 (bool), avoidFloors (int[]), preferredFloors (int[]), requireRoom (string|null), avoidRooms (string[]), quiet (bool), awayFromLiftOrStairs (bool), highFloor (bool), lowFloor (bool), preferFamily (bool), preferDouble (bool), adjacentBookingIds (string[]), sameFloorBookingIds (string[]), summary (string).
Respect negations carefully ("not floor 1" means avoidFloors:[1], requireFloor1:false).`,
    userPrompt: `Booking ${booking.booking_id} (${booking.guest}), type=${booking.room_type}, children=${booking.children}, step_free=${booking.step_free}.
Comment: "${booking.comment}"
Other bookings: ${companions}`,
  });

  if (!res || typeof res !== "object") return baseConstraints;

  const merged = { ...baseConstraints };
  if (res.requireFloor1 === true) merged.requireFloor1 = true;
  if (res.quiet === true) merged.quiet = true;
  if (res.awayFromLiftOrStairs === true) merged.awayFromLiftOrStairs = true;
  if (res.highFloor === true && !merged.requireFloor1) merged.highFloor = true;
  if (res.lowFloor === true) merged.lowFloor = true;
  if (res.preferFamily === true) {
    merged.preferFamily = true;
    merged.preferMinRank = Math.max(merged.preferMinRank, 3);
  }
  if (res.preferDouble === true) {
    merged.preferDouble = true;
    merged.preferMinRank = Math.max(merged.preferMinRank, 2);
  }
  if (Array.isArray(res.avoidFloors)) {
    merged.avoidFloors.push(...res.avoidFloors.map(Number).filter((f) => f >= 1 && f <= 4 && !(merged.requireFloor1 && f === 1)));
  }
  if (Array.isArray(res.preferredFloors)) {
    merged.preferredFloors.push(...res.preferredFloors.map(Number).filter((f) => f >= 1 && f <= 4));
  }
  if (res.requireRoom && ROOM_BY_ID[normalizeRoomId(res.requireRoom)]) {
    merged.requireRoom = normalizeRoomId(res.requireRoom);
  }
  if (Array.isArray(res.avoidRooms)) {
    merged.avoidRooms.push(...res.avoidRooms.map(normalizeRoomId).filter((r) => r && ROOM_BY_ID[r]));
  }
  if (Array.isArray(res.adjacentBookingIds)) {
    merged.adjacentBookingIds.push(...res.adjacentBookingIds.map(String));
  }
  if (Array.isArray(res.sameFloorBookingIds)) {
    merged.sameFloorBookingIds.push(...res.sameFloorBookingIds.map(String));
  }
  if (res.summary && typeof res.summary === "string") {
    merged.notes.push(`AI: ${res.summary.slice(0, 120)}`);
  }

  return dedupeConstraints(merged);
}

function ordinalToFloor(word) {
  const w = String(word).toLowerCase();
  if (w === "1st" || w === "first") return 1;
  if (w === "2nd" || w === "second") return 2;
  if (w === "3rd" || w === "third") return 3;
  if (w === "4th" || w === "fourth") return 4;
  return null;
}

function dedupeConstraints(c) {
  c.preferredFloors = [...new Set(c.preferredFloors)];
  c.avoidFloors = [...new Set(c.avoidFloors)];
  c.avoidRooms = [...new Set(c.avoidRooms)];
  c.adjacentBookingIds = [...new Set(c.adjacentBookingIds)];
  c.sameFloorBookingIds = [...new Set(c.sameFloorBookingIds)];
  c.avoidBookingIds = [...new Set(c.avoidBookingIds)];
  c.adjacentNames = [...new Set(c.adjacentNames)];
  c.sameFloorNames = [...new Set(c.sameFloorNames)];
  c.avoidNames = [...new Set(c.avoidNames)];
  c.tags = [...new Set(c.tags)];
  c.notes = [...new Set(c.notes)];
  return c;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
