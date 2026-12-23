export class HotelApiError extends Error {
  constructor(message, { status = 0, body = null, path = "", method = "GET" } = {}) {
    super(message);
    this.name = "HotelApiError";
    this.status = status;
    this.body = body;
    this.path = path;
    this.method = method;

    const text = typeof body === "string" ? body : JSON.stringify(body || "");
    this.isNoDayRunning = /no hotel day is running|not started|no active day/i.test(text);
    this.isDayFinished = /day has finished|day is over|day ended|already finished/i.test(text);
    this.isAlreadyReplied =
      /already\s+(?:replied|answered|has\s+a\s+reply|been\s+(?:replied|answered))|this message already has a reply|duplicate\s+reply/i.test(
        text
      );
    this.isAlreadyCleaning = /cleaner\s+is\s+already\s+in|already\s+(?:being\s+)?clean/i.test(text);
    this.isAlreadyRepairing = /repair\s+(?:person|tech)?\s*(?:is\s+)?already|already\s+being\s+repaired/i.test(text);
    this.isAuthError = status === 401 || status === 403;
    this.retryable = status === 429 || status === 502 || status === 503 || status === 504 || status === 0;
  }
}

/**
 * Rate-limited HTTP client for the Azzurro Hotel API.
 * Strictly spaces requests so throughput stays under 5 req/s (default 3.5 req/s).
 */
export class HotelApiClient {
  constructor({ baseUrl, apiKey, maxRps = 3.5, onHotelTime = null, logger = null }) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.minIntervalMs = Math.ceil(1000 / Math.max(0.5, maxRps));
    this.onHotelTime = onHotelTime;
    this.logger = logger;

    this._queue = Promise.resolve();
    this._lastRequestAt = 0;
    this._roomIdAsNumber = null; // dynamically matched to API payload type
    this.stats = {
      requests: 0,
      errors: 0,
      rateLimited: 0,
      retries: 0,
      lastStatus: null,
      lastError: null,
      lastRequestAt: null,
    };
  }

  setBaseUrl(url) {
    this.baseUrl = String(url).replace(/\/+$/, "");
  }

  setApiKey(key) {
    this.apiKey = String(key).trim();
  }

  setRoomIdFormat(sampleRoom) {
    if (sampleRoom !== undefined && sampleRoom !== null) {
      this._roomIdAsNumber = typeof sampleRoom === "number";
    }
  }

  formatRoomForApi(room) {
    if (this._roomIdAsNumber === true) return Number(room);
    if (this._roomIdAsNumber === false) return String(room);
    // Default to numeric room IDs (e.g. 304) unless API returns strings
    const num = Number(room);
    return Number.isInteger(num) ? num : String(room);
  }

  _schedule(fn) {
    const task = this._queue.then(async () => {
      const now = Date.now();
      const waitMs = Math.max(0, this._lastRequestAt + this.minIntervalMs - now);
      if (waitMs > 0) await sleep(waitMs);
      this._lastRequestAt = Date.now();
      return fn();
    });
    // Ensure queue survives errors
    this._queue = task.catch(() => {});
    return task;
  }

  async _request(method, path, body = undefined, { maxRetries = 2, allowNetworkRetry = true } = {}) {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        const result = await this._schedule(async () => {
          this.stats.requests += 1;
          this.stats.lastRequestAt = new Date().toISOString();

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 12000);
          let res;
          try {
            res = await fetch(url, {
              method,
              headers,
              body: body !== undefined ? JSON.stringify(body) : undefined,
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }

          this.stats.lastStatus = res.status;
          const rawText = await res.text();
          let data = null;
          if (rawText) {
            try {
              data = JSON.parse(rawText);
            } catch {
              data = { raw: rawText };
            }
          }

          if (data && data.hotel_time !== undefined && this.onHotelTime) {
            this.onHotelTime(data.hotel_time);
          }

          if (!res.ok) {
            const msg = (data && (data.error || data.message)) || `HTTP ${res.status} on ${method} ${path}`;
            throw new HotelApiError(msg, { status: res.status, body: data, path, method });
          }

          return data;
        });

        this.stats.lastError = null;
        return result;
      } catch (err) {
        const isApiErr = err instanceof HotelApiError;
        const apiErr = isApiErr
          ? err
          : new HotelApiError(err.message || "Network error", { status: 0, body: null, path, method });

        this.stats.errors += 1;
        this.stats.lastError = apiErr.message;

        if (apiErr.status === 429) {
          this.stats.rateLimited += 1;
        }

        const shouldRetry =
          attempt <= maxRetries &&
          !apiErr.isNoDayRunning &&
          !apiErr.isDayFinished &&
          !apiErr.isAuthError &&
          !apiErr.isAlreadyReplied &&
          !apiErr.isAlreadyCleaning &&
          !apiErr.isAlreadyRepairing &&
          apiErr.retryable &&
          (apiErr.status !== 0 || allowNetworkRetry);

        if (!shouldRetry) throw apiErr;

        this.stats.retries += 1;
        const backoffMs = apiErr.status === 429 ? 1200 * attempt : 500 * Math.pow(2, attempt - 1);
        if (this.logger) {
          this.logger.warn(`Retrying ${method} ${path} (attempt ${attempt}/${maxRetries}) in ${backoffMs}ms: ${apiErr.message}`);
        }
        await sleep(backoffMs);
      }
    }
  }

  getStatus() {
    return this._request("GET", "/status", undefined, { maxRetries: 2 });
  }

  async getRooms() {
    const data = await this._request("GET", "/rooms", undefined, { maxRetries: 2 });
    const list = Array.isArray(data) ? data : data?.rooms || [];
    if (list.length > 0 && list[0].room !== undefined) {
      this.setRoomIdFormat(list[0].room);
    }
    return data;
  }

  getBookings(query = "") {
    const suffix = query ? (query.startsWith("?") ? query : `?${query}`) : "";
    return this._request("GET", `/bookings${suffix}`, undefined, { maxRetries: 2 });
  }

  getEvents(after = 0) {
    return this._request("GET", `/events?after=${encodeURIComponent(after)}`, undefined, { maxRetries: 2 });
  }

  assignRoom(bookingId, room) {
    return this._request(
      "POST",
      "/assign",
      { booking_id: bookingId, room: this.formatRoomForApi(room) },
      { maxRetries: 2, allowNetworkRetry: true }
    );
  }

  cleanRoom(room) {
    // Only retry 429 inside client; timeouts/5xx may already have dispatched the cleaner
    return this._request(
      "POST",
      "/clean",
      { room: this.formatRoomForApi(room) },
      { maxRetries: 0, allowNetworkRetry: false }
    );
  }

  repairRoom(room) {
    // Only retry via outer loop after checking state; timeouts may already have dispatched repair
    return this._request(
      "POST",
      "/repair",
      { room: this.formatRoomForApi(room) },
      { maxRetries: 0, allowNetworkRetry: false }
    );
  }

  replyMessage({ message_id, text, topics, escalate }) {
    return this._request(
      "POST",
      "/reply",
      {
        message_id,
        text: String(text),
        topics: Array.isArray(topics) ? topics : [],
        escalate: Boolean(escalate),
      },
      // NEVER auto-retry non-idempotent POST /reply on timeout or 5xx
      { maxRetries: 0, allowNetworkRetry: false }
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
