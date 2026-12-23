/**
 * Parse various hotel timestamp formats into integer minutes since midnight (0..1439+).
 * Supports "09:30", "9:30:00", ISO strings ("2026-12-23T09:30:00Z"), and numeric minutes.
 */
export function parseHotelMinutes(value) {
  if (value === null || value === undefined || value === "") return null;

  if (typeof value === "number" && Number.isFinite(value)) {
    // Distinguish minute-of-day (0..2880) vs Unix epoch
    if (value >= 0 && value <= 2880) return Math.round(value);
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.getUTCHours() * 60 + d.getUTCMinutes();
    }
    return null;
  }

  const str = String(value).trim();
  if (!str) return null;

  // "HH:MM" or "HH:MM:SS"
  const hhmm = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (hhmm) {
    const h = Number(hhmm[1]);
    const m = Number(hhmm[2]);
    if (h >= 0 && h <= 47 && m >= 0 && m <= 59) return h * 60 + m;
  }

  // ISO timestamp or "YYYY-MM-DD HH:MM"
  const iso = str.match(/T(\d{2}):(\d{2})/) || str.match(/\s(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (iso) {
    const h = Number(iso[1]);
    const m = Number(iso[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return h * 60 + m;
  }

  // "3pm", "3:30 pm", "11 a.m."
  const ampm = str.match(/^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)$/i);
  if (ampm) {
    let h = Number(ampm[1]);
    const m = Number(ampm[2] || 0);
    const isPm = ampm[3].toLowerCase().startsWith("p");
    if (h === 12) h = isPm ? 12 : 0;
    else if (isPm) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return h * 60 + m;
  }

  return null;
}

export function formatHotelMinutes(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "--:--";
  const clamped = Math.max(0, Math.round(minutes));
  const h = Math.floor(clamped / 60) % 24;
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Extract a clock time (in hotel minutes) mentioned in free-form English text.
 * Supports "by 15:00", "around 3:30pm", "at 9 am", "half past 2", "by noon",
 * and relative durations ("within 2 hours", "in 45 minutes") when currentMinutes is given.
 */
export function extractTimeFromText(text, currentMinutes = null) {
  if (!text) return null;
  const s = String(text);

  // 24-hour clock e.g. 14:30, 09:00
  const m24 = s.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (m24) {
    // Check if followed by am/pm
    const after = s.slice(m24.index + m24[0].length, m24.index + m24[0].length + 6);
    const ampmAfter = after.match(/^\s*(a\.?m\.?|p\.?m\.?)\b/i);
    let h = Number(m24[1]);
    const min = Number(m24[2]);
    if (ampmAfter) {
      const isPm = ampmAfter[1].toLowerCase().startsWith("p");
      if (h === 12) h = isPm ? 12 : 0;
      else if (isPm) h += 12;
    }
    return h * 60 + min;
  }

  // 12-hour clock without colon e.g. "3pm", "10 am", "2 p.m."
  const m12 = s.match(/\b(1[0-2]|0?[1-9])\s*(a\.?m\.?|p\.?m\.?)\b/i);
  if (m12) {
    let h = Number(m12[1]);
    const isPm = m12[2].toLowerCase().startsWith("p");
    if (h === 12) h = isPm ? 12 : 0;
    else if (isPm) h += 12;
    return h * 60;
  }

  // "noon" / "midday"
  if (/\b(noon|midday)\b/i.test(s)) return 12 * 60;

  // Relative durations if currentMinutes is available
  if (currentMinutes !== null && Number.isFinite(currentMinutes)) {
    const relHours = s.match(/\b(?:within|in|next)\s+(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b/i);
    if (relHours) return Math.round(currentMinutes + Number(relHours[1]) * 60);
    const relMins = s.match(/\b(?:within|in|next)\s+(\d+)\s*(?:minutes?|mins?)\b/i);
    if (relMins) return Math.round(currentMinutes + Number(relMins[1]));
    if (/\b(?:within|in)\s+an?\s+hour\b/i.test(s)) return Math.round(currentMinutes + 60);
    if (/\b(?:within|in)\s+half\s+an?\s+hour\b/i.test(s)) return Math.round(currentMinutes + 30);
  }

  return null;
}

/**
 * Extract time range if present, e.g. "from 13:00 to 16:00" or "between 1pm and 3pm".
 */
export function extractTimeRange(text, currentMinutes = null) {
  if (!text) return null;
  const s = String(text);
  const rangeMatch = s.match(
    /\b(?:from|between)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)?|noon|midday)\s+(?:to|and|until|-)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)?|noon|midday)\b/i
  );
  if (!rangeMatch) return null;
  const start = extractTimeFromText(rangeMatch[1], currentMinutes);
  const end = extractTimeFromText(rangeMatch[2], currentMinutes);
  if (start === null || end === null) return null;
  return { start, end };
}

export function minutesUntil(targetMinutes, currentMinutes) {
  if (targetMinutes === null || currentMinutes === null) return null;
  return targetMinutes - currentMinutes;
}
