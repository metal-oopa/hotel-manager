import { ROOM_BY_ID, normalizeRoomId } from "./config.js";
import { extractTimeFromText, extractTimeRange, formatHotelMinutes } from "./time.js";
import { callAiJson } from "./aiClient.js";

/**
 * Parse a plain-English mid-day notice into a deadline and structured suggested actions.
 * Designed conservatively so negations and unusual notices are flagged for operator review.
 */
export function parseNotice(text, currentMinutes = null) {
  const raw = String(text || "").trim();
  const lower = raw.toLowerCase();

  const deadlineMinutes = extractDeadlineMinutes(raw, currentMinutes);
  const timeRange = extractTimeRange(raw, currentMinutes);
  const floors = extractFloors(lower);
  const rooms = extractRooms(raw);
  const actions = [];
  let confidence = "low";

  const isNegatedClose = /\b(?:do not|don'?t)\s+(?:close|evacuate|vacate|move\s+guests?\s+off|clear)\b/i.test(lower);
  const isReopenNotice = /\b(?:reopen(?:ed)?|back\s+in\s+service|all\s+clear|now\s+available\s+again|issue\s+(?:is\s+)?resolved|lift\s+(?:is\s+)?(?:fixed|repaired|working\s+again))\b/i.test(lower);

  // 1. Reopen / all clear
  if (isReopenNotice) {
    if (floors.length > 0) {
      actions.push({
        type: "unblock_floors",
        floors,
        description: `Reopen floor${floors.length > 1 ? "s" : ""} ${floors.join(", ")}`,
      });
      confidence = "high";
    }
    if (rooms.length > 0) {
      actions.push({
        type: "unblock_rooms",
        rooms,
        description: `Reopen room${rooms.length > 1 ? "s" : ""} ${rooms.join(", ")}`,
      });
      confidence = "high";
    }
    if (/\b(?:lift|elevator)\b/i.test(lower)) {
      actions.push({
        type: "clear_elevator_outage",
        description: "Clear elevator outage restriction",
      });
      confidence = "high";
    }
  }

  // 2. Cleaner / repair staff shortage
  const cleanerLimitMatch =
    lower.match(/\bonly\s+(\d+|one|two|zero|no)\s+cleaner/i) ||
    lower.match(/\b(\d+|one|two)\s+cleaner[s]?\s+(?:is\s+|are\s+)?(?:unavailable|off\s+sick|went\s+home|called\s+in\s+sick|sick|away|leaving|left)/i) ||
    lower.match(/\bno\s+cleaners?\s+(?:available|until|from|for)/i);
  if (cleanerLimitMatch) {
    let newMax = 1;
    if (/no\s+cleaners/i.test(cleanerLimitMatch[0])) {
      newMax = 0;
    } else {
      const val = wordToNum(cleanerLimitMatch[1]);
      if (/unavailable|off\s+sick|went\s+home|called\s+in\s+sick|sick|away|leaving|left/i.test(cleanerLimitMatch[0])) {
        newMax = Math.max(0, 2 - val);
      } else {
        newMax = Math.max(0, Math.min(2, val));
      }
    }
    actions.push({
      type: "set_max_cleaners",
      value: newMax,
      untilMinutes: timeRange?.end ?? deadlineMinutes ?? null,
      description: `Set active cleaner limit to ${newMax}${timeRange?.end ? ` until ${formatHotelMinutes(timeRange.end)}` : ""}`,
    });
    confidence = "high";
  }

  const repairOffMatch = lower.match(/\brepair\s+(?:person|tech|technician|worker|man|woman|staff)\s+(?:is\s+)?(?:unavailable|sick|away|off|delayed|busy)\b/i);
  if (repairOffMatch) {
    actions.push({
      type: "set_max_repairers",
      value: 0,
      untilMinutes: timeRange?.end ?? deadlineMinutes ?? null,
      description: `Pause repair dispatches (0 repair staff available)${timeRange?.end ? ` until ${formatHotelMinutes(timeRange.end)}` : ""}`,
    });
    confidence = "medium";
  }

  // 3. Elevator / lift outage
  const isLiftOut =
    !isReopenNotice &&
    /\b(?:lift|elevator)\b/i.test(lower) &&
    /\b(?:broken|out\s+of\s+order|out\s+of\s+service|down|not\s+working|maintenance|repair|faulty|stuck|closed|stopped|shut\s+down)\b/i.test(lower);
  if (isLiftOut) {
    const keepEmptyUpper = /\b(?:do\s+not|don'?t|avoid|stop)\s+(?:assign|put|check)\b[^.]{0,30}\b(?:floor|upper|above|top)\b/i.test(lower);
    const affectedFloors = floors.length > 0 ? floors : keepEmptyUpper ? [3, 4] : [];
    const maxAllowedFloor = /\bfloor\s*1\b/i.test(lower) && /\bonly\b/i.test(lower) ? 1 : /\babove\s+floor\s*([1-3])\b/i.test(lower) ? Number(lower.match(/\babove\s+floor\s*([1-3])\b/i)[1]) : null;
    const blockFloors = maxAllowedFloor !== null
      ? [1, 2, 3, 4].filter((f) => f > maxAllowedFloor)
      : affectedFloors;

    actions.push({
      type: "elevator_outage",
      blockNewAssignmentsAboveFloor: maxAllowedFloor ?? (blockFloors.length ? Math.min(...blockFloors) - 1 : 2),
      moveMobilityGuestsToFloor1: true,
      description: `Elevator outage: keep step-free/mobility guests on floor 1 and avoid new assignments above floor ${maxAllowedFloor ?? (blockFloors.length ? Math.min(...blockFloors) - 1 : 2)}`,
    });
    confidence = "high";
  }

  // 4. Close / evacuate / out-of-service / leak / hazard / safety inspection on specific rooms or floors
  const isClosureOrEvac =
    !isReopenNotice &&
    !isNegatedClose &&
    /\b(?:water\s+leak|pipe\s+burst|burst\s+pipe|flood(?:ing|ed)?|fire|smoke|gas|power\s+out(?:age)?|no\s+power|electrical|fumigat\w*|pest\s+control|painting|renovat\w*|inspect(?:or|ion)|maintenance|closed|shut\s+down|out\s+of\s+(?:service|order|use)|unusable|unsafe|hazard|evacuat\w*|vacate|clear\s+(?:all\s+)?(?:guests|rooms|floor)|move\s+(?:all\s+|every\s+)?guests?\s+(?:off|out\s+of|from)|guests?\s+in\s+(?:those|these|the)\s+rooms?\s+(?:need|must|have|should)\s+(?:to\s+)?be\s+moved|need(?:s)?\s+to\s+be\s+(?:moved|vacated|cleared|emptied|evacuated)|do\s+not\s+(?:use|assign|put|book|check\s+in)|don'?t\s+(?:use|assign|put|book)|must\s+be\s+(?:empty|vacant|clear|vacated)|be\s+(?:empty|vacant|clear)\s+(?:and\s+clean\s+)?(?:at|by|before|from|for)|stay\s+(?:that\s+way|empty|vacant|clear|closed)|keep\s+(?:it|them|floor\s+\d|rooms?\s+\d)\s+empty|no\s+guests?\s+on|empty\s+(?:at|by|before)|clean\s+and\s+empty|empty\s+and\s+clean)\b/i.test(lower);

  const shouldEvacuate =
    /\b(?:evacuat\w*|vacate|move\s+(?:all\s+|every\s+)?guests?\s+(?:off|out\s+of|from)|guests?\s+in\s+(?:those|these|the)\s+rooms?\s+(?:need|must|have|should)\s+(?:to\s+)?be\s+moved|need(?:s)?\s+to\s+be\s+(?:moved|vacated|cleared|emptied|evacuated)|clear\s+(?:all\s+)?guests?|nobody\s+(?:on|in)|no\s+guests?\s+(?:on|in)|must\s+be\s+(?:empty|vacant|clear)|empty\s+(?:at|by|before|the\s+floor|floor|rooms?|and\s+clean)|clean\s+and\s+empty|water\s+leak|burst\s+pipe|flood\w*|gas|fire|smoke|fumigat\w*|power\s+out\w*|unsafe|hazard)\b/i.test(lower);

  // Extract hold-end time when phrasing says "at 16:41 and stay that way for one hour"
  const stayDurationMins = extractDurationMinutes(lower);
  const effectiveUntilMinutes =
    timeRange?.end ??
    (deadlineMinutes !== null && stayDurationMins !== null && /\b(?:stay|remain|keep)\b/i.test(lower)
      ? deadlineMinutes + stayDurationMins
      : null);

  const noCleaners =
    /\b(?:no\s+(?:one|staff|cleaners?)\s+(?:may|can|should)\s+enter|do\s+not\s+enter|no\s+entry|unsafe\s+for\s+staff|fumigat\w*|gas\s+leak|fire|smoke|chemical\s+spill)\b/i.test(lower);

  const isOnlyHoldForGroup =
    /\b(?:vip|group|conference|wedding|tour|delegation|reserve|hold)\b/i.test(lower) &&
    !/\b(?:leak|flood|fire|gas|evacuat|vacate|out\s+of\s+service|closed|broken|pest|fumigat|moved|inspector|inspection)\b/i.test(lower);

  if (isClosureOrEvac && !isOnlyHoldForGroup && !isLiftOut) {
    if (rooms.length > 0) {
      actions.push({
        type: shouldEvacuate ? "evacuate_and_block_rooms" : "block_rooms",
        rooms,
        untilMinutes: effectiveUntilMinutes,
        noCleaners,
        reason: raw.slice(0, 140),
        description: `${shouldEvacuate ? "Block & evacuate" : "Block"} room${rooms.length > 1 ? "s" : ""} ${rooms.join(", ")}${effectiveUntilMinutes ? ` until ${formatHotelMinutes(effectiveUntilMinutes)}` : ""}${noCleaners ? " (no staff entry)" : ""}`,
      });
      confidence = "high";
    }
    if (floors.length > 0 && rooms.length === 0) {
      actions.push({
        type: shouldEvacuate ? "evacuate_and_block_floors" : "block_floors",
        floors,
        untilMinutes: effectiveUntilMinutes,
        noCleaners,
        reason: raw.slice(0, 140),
        description: `${shouldEvacuate ? "Block & evacuate" : "Block"} floor${floors.length > 1 ? "s" : ""} ${floors.join(", ")}${effectiveUntilMinutes ? ` until ${formatHotelMinutes(effectiveUntilMinutes)}` : ""}${noCleaners ? " (no staff entry)" : ""}`,
      });
      confidence = "high";
    }
  }

  // 5. Hold / reserve clean rooms for VIP/group
  if (isOnlyHoldForGroup) {
    const qtyMatch = lower.match(/\b(\d+|one|two|three|four|five)\s+(?:clean\s+|empty\s+|vacant\s+)?(single|double|family)?\s*rooms?\b/i);
    if (rooms.length > 0) {
      actions.push({
        type: "hold_rooms",
        rooms,
        reason: raw.slice(0, 120),
        description: `Hold specific room${rooms.length > 1 ? "s" : ""} ${rooms.join(", ")} empty and clean`,
      });
      confidence = "high";
    } else if (qtyMatch) {
      const count = wordToNum(qtyMatch[1]);
      const type = qtyMatch[2] ? qtyMatch[2].toLowerCase() : "any";
      actions.push({
        type: "hold_quota",
        count,
        roomType: type,
        floors,
        description: `Hold ${count} clean ${type === "any" ? "" : `${type} `}room${count > 1 ? "s" : ""}${floors.length ? ` on floor ${floors.join("/")}` : ""}`,
      });
      confidence = "medium";
    }
  }

  // 6. Force clean / force repair
  if (/\b(?:clean|reclean|re-clean|saniti[sz]e|deep\s+clean|mop|tidy)\b/i.test(lower) && !isNegatedClose) {
    const targetRooms = rooms.length > 0 ? rooms : floors.flatMap((f) => [1, 2, 3, 4, 5].map((u) => `${f}0${u}`));
    if (targetRooms.length > 0 && !/\bno\s+cleaners?/i.test(lower)) {
      actions.push({
        type: "priority_clean",
        rooms: targetRooms,
        description: `Prioritize cleaning for room${targetRooms.length > 1 ? "s" : ""} ${targetRooms.join(", ")}`,
      });
      if (confidence === "low") confidence = "medium";
    }
  }

  if (/\b(?:repair|fix|send\s+(?:the\s+)?repair|maintenance\s+check|engineer)\b/i.test(lower) && rooms.length > 0) {
    actions.push({
      type: "priority_repair",
      rooms,
      description: `Prioritize repair for room${rooms.length > 1 ? "s" : ""} ${rooms.join(", ")}`,
    });
    if (confidence === "low") confidence = "medium";
  }

  // 7. Noise notice on a floor
  if (/\b(?:noise|noisy|loud|drilling|construction|building\s+work|jackhammer|sanding|carpentry)\b/i.test(lower) && floors.length > 0) {
    actions.push({
      type: "mark_noisy_floors",
      floors,
      untilMinutes: timeRange?.end ?? deadlineMinutes ?? null,
      description: `Mark floor${floors.length > 1 ? "s" : ""} ${floors.join(", ")} noisy (avoid placing quiet guests there)`,
    });
    if (confidence === "low") confidence = "medium";
  }

  // 8. Move a specific booking mentioned in the notice
  const moveBookingMatch = raw.match(/\bmove\s+(?:booking\s+)?([A-Za-z0-9_-]{3,20})\s+to\s+(?:room\s+)?([1-4]0[1-5])\b/i);
  if (moveBookingMatch && ROOM_BY_ID[normalizeRoomId(moveBookingMatch[2])]) {
    actions.push({
      type: "move_booking",
      bookingId: moveBookingMatch[1],
      room: normalizeRoomId(moveBookingMatch[2]),
      description: `Move booking ${moveBookingMatch[1]} to room ${normalizeRoomId(moveBookingMatch[2])}`,
    });
    confidence = "high";
  }

  return {
    text: raw,
    deadlineMinutes,
    deadlineFormatted: deadlineMinutes !== null ? formatHotelMinutes(deadlineMinutes) : null,
    timeRange,
    affectedFloors: floors,
    affectedRooms: rooms,
    actions,
    confidence,
    requiresReview: actions.length === 0 || confidence !== "high",
    unmatchedWarning:
      actions.length === 0
        ? "Could not confidently map this notice to automatic actions. Review and apply manual controls below."
        : null,
  };
}

export async function parseNoticeWithAi(aiConfig, text, currentMinutes = null) {
  const det = parseNotice(text, currentMinutes);
  if (!aiConfig?.enabled) return det;

  const aiRes = await callAiJson(aiConfig, {
    systemPrompt: `You interpret urgent operational notices for a 20-room hotel (floors 1-4, rooms x01-x05).
Return JSON:
{
  "deadlineHHMM": "HH:MM" or null,
  "summary": "short plain English summary",
  "actions": [
    // Allowed action types:
    // {"type":"evacuate_and_block_floors","floors":[3],"reason":"...","description":"..."}
    // {"type":"block_floors","floors":[3],"reason":"...","description":"..."}
    // {"type":"evacuate_and_block_rooms","rooms":["201"],"reason":"...","description":"..."}
    // {"type":"block_rooms","rooms":["201"],"reason":"...","description":"..."}
    // {"type":"hold_rooms","rooms":["401"],"reason":"...","description":"..."}
    // {"type":"hold_quota","count":2,"roomType":"double","floors":[],"description":"..."}
    // {"type":"set_max_cleaners","value":1,"description":"..."}
    // {"type":"set_max_repairers","value":0,"description":"..."}
    // {"type":"priority_clean","rooms":["103"],"description":"..."}
    // {"type":"priority_repair","rooms":["204"],"description":"..."}
    // {"type":"elevator_outage","blockNewAssignmentsAboveFloor":1,"moveMobilityGuestsToFloor1":true,"description":"..."}
    // {"type":"mark_noisy_floors","floors":[2],"description":"..."}
    // {"type":"unblock_floors","floors":[3],"description":"..."}
    // {"type":"unblock_rooms","rooms":["201"],"description":"..."}
  ]
}
Be conservative and accurate with negations.`,
    userPrompt: `Current hotel time: ${formatHotelMinutes(currentMinutes)}
Notice: "${text}"`,
  });

  if (!aiRes || !Array.isArray(aiRes.actions) || aiRes.actions.length === 0) return det;

  const allowedTypes = new Set([
    "evacuate_and_block_floors",
    "block_floors",
    "evacuate_and_block_rooms",
    "block_rooms",
    "hold_rooms",
    "hold_quota",
    "set_max_cleaners",
    "set_max_repairers",
    "priority_clean",
    "priority_repair",
    "elevator_outage",
    "mark_noisy_floors",
    "unblock_floors",
    "unblock_rooms",
    "move_booking",
  ]);
  const validAiActions = aiRes.actions.filter((a) => a && allowedTypes.has(a.type));
  if (validAiActions.length === 0) return det;

  return {
    ...det,
    summary: aiRes.summary || undefined,
    deadlineMinutes: det.deadlineMinutes ?? (aiRes.deadlineHHMM ? extractTimeFromText(aiRes.deadlineHHMM, currentMinutes) : null),
    actions: validAiActions.map((a) => ({ ...a, source: "ai" })),
    requiresReview: true, // Always allow quick operator confirmation for AI-parsed notices unless user toggles auto-apply
    unmatchedWarning: null,
  };
}

function extractDeadlineMinutes(raw, currentMinutes) {
  // Prioritize explicit deadline phrases first ("at 16:41", "by 15:00", "before 14:30")
  const deadlineClause = raw.match(/\b(?:by|before|at|deadline(?:\s+is)?|no\s+later\s+than|until|within|in\s+the\s+next)\s+[^.,;\n]{1,30}/i);
  if (deadlineClause) {
    const t = extractTimeFromText(deadlineClause[0], currentMinutes);
    if (t !== null) return t;
  }
  return extractTimeFromText(raw, currentMinutes);
}

function extractDurationMinutes(lower) {
  const hrMatch = lower.match(/\bfor\s+(?:an?|one|two|three|four|\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b/i);
  if (hrMatch) {
    const w = hrMatch[0].match(/(an?|one|two|three|four|\d+(?:\.\d+)?)/i)?.[1]?.toLowerCase();
    const num = w === "a" || w === "an" ? 1 : wordToNum(w);
    return Math.round(num * 60);
  }
  const minMatch = lower.match(/\bfor\s+(\d+)\s*(?:minutes?|mins?)\b/i);
  if (minMatch) return Number(minMatch[1]);
  if (/\bfor\s+half\s+an?\s+hour\b/i.test(lower)) return 30;
  return null;
}

function extractFloors(lower) {
  const floors = new Set();

  // "floors 2 and 3", "floor 2, 3"
  const multi = lower.match(/\bfloors?\s+([1-4](?:\s*(?:,|and|&|or|-|to)\s*[1-4])+)/gi);
  if (multi) {
    for (const chunk of multi) {
      const range = chunk.match(/([1-4])\s*(?:-|to)\s*([1-4])/);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        for (let f = Math.min(a, b); f <= Math.max(a, b); f++) floors.add(f);
      } else {
        for (const d of chunk.match(/[1-4]/g) || []) floors.add(Number(d));
      }
    }
  }

  // Single "floor 3"
  let m;
  const single = /\bfloor\s*([1-4])\b/gi;
  while ((m = single.exec(lower)) !== null) {
    // Skip "above floor 2" which means 3 and 4
    const before = lower.slice(Math.max(0, m.index - 10), m.index);
    if (/\babove\s*$/i.test(before)) {
      for (let f = Number(m[1]) + 1; f <= 4; f++) floors.add(f);
    } else if (/\bbelow\s*$/i.test(before)) {
      for (let f = 1; f < Number(m[1]); f++) floors.add(f);
    } else {
      floors.add(Number(m[1]));
    }
  }

  if (/\b(?:ground|first|1st)\s+floor\b/i.test(lower)) floors.add(1);
  if (/\b(?:second|2nd)\s+floor\b/i.test(lower)) floors.add(2);
  if (/\b(?:third|3rd)\s+floor\b/i.test(lower)) floors.add(3);
  if (/\b(?:fourth|4th|top)\s+floor\b/i.test(lower)) floors.add(4);

  return [...floors].sort((a, b) => a - b);
}

function extractRooms(raw) {
  const rooms = new Set();
  // Range like "rooms 301-304" or "201 to 203"
  const rangeRe = /\b([1-4]0[1-5])\s*(?:-|–|to)\s*([1-4]0[1-5])\b/g;
  let m;
  while ((m = rangeRe.exec(raw)) !== null) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    for (let r = Math.min(start, end); r <= Math.max(start, end); r++) {
      if (ROOM_BY_ID[String(r)]) rooms.add(String(r));
    }
  }
  const singleRe = /\b([1-4]0[1-5])\b/g;
  while ((m = singleRe.exec(raw)) !== null) {
    const id = normalizeRoomId(m[1]);
    if (id && ROOM_BY_ID[id]) rooms.add(id);
  }
  return [...rooms].sort();
}

function wordToNum(word) {
  const w = String(word || "").toLowerCase();
  if (w === "zero" || w === "no") return 0;
  if (w === "one") return 1;
  if (w === "two") return 2;
  if (w === "three") return 3;
  if (w === "four") return 4;
  if (w === "five") return 5;
  const n = Number(w);
  return Number.isFinite(n) ? n : 1;
}
