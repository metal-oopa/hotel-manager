import "dotenv/config";
import path from "node:path";

export const VALID_TOPICS = Object.freeze([
  "room_problem",
  "noise",
  "late_arrival",
  "early_checkin",
  "refund",
  "lost_property",
  "safety",
  "question",
]);

export const ROOM_TYPE_RANK = Object.freeze({
  single: 1,
  double: 2,
  family: 3,
});

export const HOTEL_OPEN_MINUTES = 6 * 60;  // 06:00
export const HOTEL_CLOSE_MINUTES = 22 * 60; // 22:00

export function roomTypeFromNumber(roomNumber) {
  const num = Number(roomNumber);
  const unit = num % 10;
  if (unit === 1 || unit === 2) return "single";
  if (unit === 3 || unit === 4) return "double";
  if (unit === 5) return "family";
  return "single";
}

export function getRoomMeta(roomId) {
  const num = Number(roomId);
  const floor = Math.floor(num / 100);
  const unit = num % 10;
  const type = roomTypeFromNumber(num);
  return {
    room: String(num),
    roomNumber: num,
    floor,
    unit,
    type,
    rank: ROOM_TYPE_RANK[type],
    stepFree: floor === 1,
  };
}

export const ALL_ROOMS = Object.freeze(
  [1, 2, 3, 4].flatMap((floor) =>
    [1, 2, 3, 4, 5].map((unit) => getRoomMeta(floor * 100 + unit))
  )
);

export const ROOM_BY_ID = Object.freeze(
  Object.fromEntries(ALL_ROOMS.map((r) => [r.room, r]))
);

export function normalizeRoomId(value) {
  if (value === null || value === undefined || value === "") return null;
  const str = String(value).trim();
  const match = str.match(/\b([1-4]0[1-5])\b/);
  if (match) return match[1];
  const parsed = Number(str);
  if (Number.isInteger(parsed) && ROOM_BY_ID[String(parsed)]) return String(parsed);
  return str;
}

export function normalizeRoomType(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v.includes("family") || v.includes("suite") || v.includes("quad")) return "family";
  if (v.includes("double") || v.includes("twin") || v.includes("queen") || v.includes("king")) return "double";
  if (v.includes("single") || v.includes("standard")) return "single";
  return "single";
}

function toNumber(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(val).trim().toLowerCase());
}

export function loadConfig() {
  const rawBase = (process.env.HOTEL_API_BASE || "https://ai-interview.azzurrohotels.com/api/hotel/v1").trim();
  const aiProvider = (process.env.AI_PROVIDER || "none").trim().toLowerCase();
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();

  return {
    hotelApiBase: rawBase.replace(/\/+$/, ""),
    hotelApiKey: (process.env.HOTEL_API_KEY || "").trim(),
    port: toNumber(process.env.PORT, 3000),
    engineAutoStart: toBool(process.env.ENGINE_AUTO_START, true),
    pollIntervalMs: Math.max(500, toNumber(process.env.POLL_INTERVAL_MS, 2000)),
    maxRps: Math.min(4.5, Math.max(0.5, toNumber(process.env.MAX_RPS, 3.5))),
    roomsRefreshMs: Math.max(2000, toNumber(process.env.ROOMS_REFRESH_MS, 4000)),
    bookingsRefreshMs: Math.max(5000, toNumber(process.env.BOOKINGS_REFRESH_MS, 15000)),
    preassignWindowMinutes: Math.max(0, toNumber(process.env.PREASSIGN_WINDOW_MINUTES, 60)),
    maxCleaners: Math.max(0, toNumber(process.env.MAX_CLEANERS, 2)),
    maxRepairers: Math.max(0, toNumber(process.env.MAX_REPAIRERS, 1)),
    cleanDurationMinutes: Math.max(5, toNumber(process.env.CLEAN_DURATION_MINUTES, 30)),
    repairDurationMinutes: Math.max(5, toNumber(process.env.REPAIR_DURATION_MINUTES, 45)),
    cleanSlaMinutes: Math.max(30, toNumber(process.env.CLEAN_SLA_MINUTES, 240)),
    repairSlaMinutes: Math.max(30, toNumber(process.env.REPAIR_SLA_MINUTES, 120)),
    replySlaMinutes: Math.max(10, toNumber(process.env.REPLY_SLA_MINUTES, 120)),
    safetyReplySlaMinutes: Math.max(5, toNumber(process.env.SAFETY_REPLY_SLA_MINUTES, 30)),
    guestWaitLimitMinutes: 30,
    noticeAutoApply: toBool(process.env.NOTICE_AUTO_APPLY, false),
    stateFile: path.resolve(process.cwd(), process.env.STATE_FILE || "./data/runtime-state.json"),
    logDir: path.resolve(process.cwd(), process.env.LOG_DIR || "./logs"),
    logToFile: toBool(process.env.LOG_TO_FILE, true),
    ai: {
      provider: aiProvider,
      geminiApiKey: geminiKey,
      geminiModel: (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim(),
      openaiApiKey: openaiKey,
      openaiModel: (process.env.OPENAI_MODEL || "gpt-4o-mini").trim(),
      timeoutMs: Math.max(1500, toNumber(process.env.AI_TIMEOUT_MS, 8000)),
      enabled:
        (aiProvider === "gemini" && Boolean(geminiKey)) ||
        (aiProvider === "openai" && Boolean(openaiKey)),
    },
  };
}
