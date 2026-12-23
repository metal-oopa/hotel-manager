import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { loadConfig, VALID_TOPICS } from "./config.js";
import { HotelEngine } from "./hotelEngine.js";
import { createRunLogger } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, "../public");

export function createServer(config = loadConfig()) {
  const app = express();
  const engine = new HotelEngine(config);

  app.use(express.json({ limit: "1mb" }));
  app.use(express.static(publicDir));

  // --- Live Server-Sent Events stream for real-time operations console ---
  const sseClients = new Set();
  engine.on("update", (snapshot) => {
    const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  app.get("/api/stream", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify(engine.getSnapshot())}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
  });

  // --- Snapshot & Meta ---
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, validTopics: VALID_TOPICS, dayStatus: engine.store.dayStatus });
  });

  app.get("/api/dashboard", (_req, res) => {
    res.json(engine.getSnapshot());
  });

  app.get("/api/notices", (_req, res) => {
    res.json({ notices: [...engine.store.notices].reverse(), rules: engine.store.rules });
  });

  // --- Engine Lifecycle Controls ---
  app.post("/api/engine/start", (_req, res) => {
    engine.start();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post("/api/engine/stop", (_req, res) => {
    engine.stop();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post("/api/engine/pause", (req, res) => {
    engine.setPaused(req.body?.paused ?? true);
    res.json({ ok: true, paused: engine.paused });
  });

  app.post("/api/engine/tick", async (_req, res, next) => {
    try {
      await engine.runTick();
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/engine/reset", (_req, res) => {
    engine.resetState();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post("/api/engine/connection", (req, res) => {
    const { baseUrl, apiKey } = req.body || {};
    engine.updateConnection({ baseUrl, apiKey });
    res.json({ ok: true, apiBase: engine.config.hotelApiBase });
  });

  // --- Notice Plan Execution ---
  app.post("/api/notices/:id/apply", async (req, res, next) => {
    try {
      const result = await engine.applyNoticePlan(req.params.id, req.body?.actions || null);
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/notices/:id/dismiss", (req, res, next) => {
    try {
      const notice = engine.dismissNotice(req.params.id);
      res.json({ ok: true, notice });
    } catch (err) {
      next(err);
    }
  });

  // --- Operational Rules (Block/Unblock floor or room, Holds, Staff Limits) ---
  app.post("/api/rules/action", (req, res) => {
    const result = engine.applyManualRule(req.body || {});
    res.json({ ok: true, ...result });
  });

  app.patch("/api/rules", (req, res) => {
    const rules = engine.updateRulesConfig(req.body || {});
    res.json({ ok: true, rules });
  });

  // --- Manual API Overrides ---
  app.post("/api/override/assign", async (req, res, next) => {
    try {
      const { booking_id, room } = req.body || {};
      if (!booking_id || !room) {
        return res.status(400).json({ error: "booking_id and room are required." });
      }
      const result = await engine.manualAssign(String(booking_id), String(room));
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/override/clean", async (req, res, next) => {
    try {
      const { room, force } = req.body || {};
      if (!room) return res.status(400).json({ error: "room is required." });
      const result = await engine.manualClean(String(room), { force: Boolean(force) });
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/override/repair", async (req, res, next) => {
    try {
      const { room } = req.body || {};
      if (!room) return res.status(400).json({ error: "room is required." });
      const result = await engine.manualRepair(String(room));
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/override/reply", async (req, res, next) => {
    try {
      const { message_id, text, topics, escalate } = req.body || {};
      if (!message_id || !text) {
        return res.status(400).json({ error: "message_id and text are required." });
      }
      const payload = await engine.manualReply({ message_id, text, topics, escalate });
      res.json({ ok: true, payload });
    } catch (err) {
      next(err);
    }
  });

  // --- JSON Error Handler ---
  app.use((err, _req, res, _next) => {
    res.status(err.status && err.status >= 400 && err.status < 600 ? err.status : 400).json({
      error: err.message || "Unexpected error",
    });
  });

  return { app, engine };
}

// Direct CLI entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();
  const runLogger = createRunLogger({
    logDir: config.logDir,
    prefix: "run",
    enabled: config.logToFile,
  });
  runLogger.installConsoleTee();

  const { app, engine } = createServer(config);
  engine.setRunLogger(runLogger);
  const server = app.listen(config.port, () => {
    console.log(`\nAzzurro Hotel Operations Console running at http://localhost:${config.port}`);
    console.log(`Target API: ${config.hotelApiBase}`);
    console.log(`AI enrichment: ${config.ai.enabled ? config.ai.provider : "disabled (pure deterministic mode)"}`);
    if (runLogger.filePath) {
      console.log(`Run log file: ${runLogger.filePath}`);
    }
    console.log("");
    if (config.engineAutoStart) engine.start();
  });

  const shutdown = () => {
    console.log("\nShutting down cleanly...");
    engine.stop();
    runLogger.restoreConsole();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
