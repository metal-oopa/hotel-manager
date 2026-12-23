import fs from "node:fs";
import path from "node:path";

/**
 * Per-run file logger that tees console output to a brand-new timestamped log file
 * inside LOG_DIR (default: ./logs) so every run is cleanly archived for inspection.
 */
export function createRunLogger({ logDir = "./logs", prefix = "run", enabled = true } = {}) {
  if (!enabled) {
    return {
      filePath: null,
      write() {},
      installConsoleTee() {},
      restoreConsole() {},
    };
  }

  const resolvedDir = path.resolve(process.cwd(), logDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const stamp = formatTimestampForFile(new Date());
  let filePath = path.join(resolvedDir, `${prefix}-${stamp}.log`);
  let counter = 1;
  while (fs.existsSync(filePath)) {
    filePath = path.join(resolvedDir, `${prefix}-${stamp}-${counter++}.log`);
  }

  // Create file immediately so even short runs leave a log
  fs.writeFileSync(filePath, `=== Azzurro Hotel Run Log (${new Date().toISOString()}) ===\n`, "utf8");

  let installed = false;
  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  function appendLine(streamTag, args) {
    const line = args
      .map((a) => {
        if (typeof a === "string") return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(" ");
    const ts = new Date().toISOString();
    const out = streamTag === "LOG" ? `${line}\n` : `[${ts}] [${streamTag}] ${line}\n`;
    try {
      fs.appendFileSync(filePath, out, "utf8");
    } catch {
      // Never crash the hotel engine if disk logging fails
    }
  }

  function installConsoleTee() {
    if (installed) return;
    installed = true;
    console.log = (...args) => {
      origLog(...args);
      appendLine("LOG", args);
    };
    console.warn = (...args) => {
      origWarn(...args);
      appendLine("WARN", args);
    };
    console.error = (...args) => {
      origError(...args);
      appendLine("ERR", args);
    };
  }

  function restoreConsole() {
    if (!installed) return;
    installed = false;
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }

  return {
    filePath,
    write: (line) => appendLine("DIAG", [line]),
    installConsoleTee,
    restoreConsole,
  };
}

function formatTimestampForFile(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}
