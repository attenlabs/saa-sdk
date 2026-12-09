import type {
  AttentionClientOptions,
  AttentionEventMap,
  AttentionEventName,
  AttentionListener,
  StartOptions,
} from "./types.js";
import {
  MSG_AUDIO,
  MSG_VIDEO,
  base64ToInt16,
  frameBinary,
  type ServerMessage,
} from "./ws-protocol.js";
import {
  createAudioPipeline,
  startVideoPipeline,
  toFloat32Mono,
  StreamResampler,
  floatToPcm16,
  TARGET_SAMPLE_RATE,
  SEND_INTERVAL_SAMPLES,
  type AudioPipeline,
  type VideoPipeline,
} from "./capture.js";
import {
  applyServerProfileToWsUrl,
  allocateBody,
  applyInterruptsToWsUrl,
  applyUtteranceHandlingToWsUrl,
} from "./url.js";

const WS_PING_INTERVAL_MS = 5000;
const WS_PONG_TIMEOUT_MS = 15000;
const WS_STATS_INTERVAL_MS = 10000;
const DEFAULT_THRESHOLD = 0.7;
const DEFAULT_SERVER_URL = "https://broker.attentionlabs.ai";

// Full-jitter reconnect backoff
const RECONNECT_BASE_S = 0.5;
const RECONNECT_CAP_S = 20;
// Close codes that are NOT worth retrying — give up and surface the error.
const FATAL_CLOSE_CODES = new Set([1000, 1002, 1003, 1007, 1008, 1009, 1010, 1015]);
// Server error codes for a video profile that gets no usable video
const VIDEO_STALL_TITLES = new Map([
  ["video_stall", "Video stalled"],
  ["no_video", "No video received"],
]);
const VIDEO_STALL_REASON = "video stall";

type AnyListener = (payload?: unknown) => void;

export class AttentionClient {
  private readonly opts: AttentionClientOptions;
  private readonly listeners = new Map<AttentionEventName, Set<AnyListener>>();

  private ws: WebSocket | null = null;
  private mediaStream: MediaStream | null = null;
  private audioPipeline: AudioPipeline | null = null;
  private videoPipeline: VideoPipeline | null = null;

  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private visibilityHandler: (() => void) | null = null;
  private lastPingAt = 0;
  private lastPongAt = 0;
  private lastRttMs: number | null = null;
  private wsOpenedAt = 0;

  private sentVideo = 0;
  private skippedVideo = 0;
  private sentAudio = 0;

  private micMuted = false;
  private warmedUp = false;
  private threshold: number;
  private started = false;
  // Bumped on every start() entry and every stop() entry, mismatch means a
  // stop() (or newer start()) landed mid-startup, so this call must abort and
  // release
  private lifecycleEpoch = 0;

  // emit "Connection Stalled" at most once per stall episode; reset on pong
  private stallEmitted = false;

  // reconnect state
  private readonly autoReconnect: boolean;
  private reconnecting = false;
  private stopping = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // http origin derived from the resolved ws url — used by the client-log beacon
  private httpOrigin: string | null = null;

  private readonly enableAudio: boolean;
  private enableVideo: boolean;
  // preserves the caller's original request so a later start() retries video if failed
  private readonly enableVideoWish: boolean;
  // set when the server reports no usable video: audio-only until the next start()
  private videoOff = false;
  // false for a caller-supplied stream — stop() won't stop its tracks
  private ownsStream = true;
  private feedBuffer = new Float32Array(0); // feedAudio() carry-over
  // feedAudio() at another rate: keeps filter and phase state between calls
  private feedResampler: StreamResampler | null = null;

  // server-assigned id
  private sessionId: string | null = null;

  constructor(opts: AttentionClientOptions) {
    this.opts = opts;
    this.threshold = clamp01(opts.initialThreshold ?? DEFAULT_THRESHOLD);
    this.enableAudio = opts.enableAudio !== false;
    this.enableVideoWish = opts.enableVideo !== false;
    this.enableVideo = this.enableVideoWish;
    this.autoReconnect = opts.autoReconnect !== false;
  }

  on<E extends AttentionEventName>(
    event: E,
    listener: AttentionListener<E>,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as AnyListener);
    return () => this.off(event, listener);
  }

  off<E extends AttentionEventName>(
    event: E,
    listener: AttentionListener<E>,
  ): void {
    this.listeners.get(event)?.delete(listener as AnyListener);
  }

  private emit<E extends AttentionEventName>(
    event: E,
    payload?: AttentionEventMap[E],
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[saa-js] listener for '${event}' threw:`, err);
      }
    }
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get currentThreshold(): number {
    return this.threshold;
  }

  async start(options: StartOptions = {}): Promise<void> {
    if (this.started) throw new Error("AttentionClient already started");
    this.started = true;

    const epoch = ++this.lifecycleEpoch;
    // reset reconnect state here (not in stop()) so a late reconnect callback
    // after stop() still sees stopping=true and bails
    this.stopping = false;
    this.reconnecting = false;
    this.reconnectAttempt = 0;
    // restore the caller's original video wish: an audio-only fallback in a
    // prior session must not silently pin this one audio-only if a camera is back
    this.enableVideo = this.enableVideoWish;
    this.videoOff = false;

    const videoEl = options.videoElement ?? null;
    const videoOpts = this.opts.video ?? {};
    const audioOpts = this.opts.audio ?? {};

    if (this.enableVideo && !videoEl) {
      this.started = false;
      throw new Error(
        "start() needs options.videoElement when video capture is enabled — " +
          "pass enableVideo:false for audio-only or feedVideo() mode",
      );
    }

    const audioConstraints = this.enableAudio
      ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      : false;

    // caller-supplied stream skips getUserMedia; both disabled = no capture
    try {
      if (options.mediaStream) {
        this.mediaStream = options.mediaStream;
        this.ownsStream = false;
      } else if (this.enableAudio || this.enableVideo) {
        this.mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
          video: this.enableVideo
            ? {
                width: { ideal: videoOpts.width ?? 1920, max: videoOpts.width ?? 1920 },
                height: { ideal: videoOpts.height ?? 1080, max: videoOpts.height ?? 1080 },
              }
            : false,
        });
        this.ownsStream = true;
      }
    } catch (err) {
      // camera errors: permission denied, device held by another app shouldn't kill a session
      // Retry with the same audio constraints and no video (audio-only server profile)
      if (
        this.enableVideo &&
        this.enableAudio &&
        !options.mediaStream &&
        isRecoverableCameraError(err)
      ) {
        try {
          this.mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints,
            video: false,
          });
          this.ownsStream = true;
          this.enableVideo = false;
          this.emit("error", {
            title: "Camera unavailable",
            message:
              "Could not access the camera — continuing with an audio-only session.",
            detail: describeCameraError(err),
            kind: "environment",
            retriable: false,
          });
        } catch (audioErr) {
          // audio-only also failed — genuinely fatal
          this.started = false;
          throw audioErr;
        }
      } else {
        this.started = false;
        throw err;
      }
    }
    if (this.lifecycleEpoch !== epoch) return this.abortStart();

    if (this.enableVideo && videoEl && this.mediaStream) {
      videoEl.srcObject = this.mediaStream;
      if (!videoEl.videoWidth) {
        await new Promise<void>((resolve) =>
          videoEl.addEventListener("loadedmetadata", () => resolve(), {
            once: true,
          }),
        );
      }
    }
    if (this.lifecycleEpoch !== epoch) return this.abortStart();

    try {
      await this.connectWS();
    } catch (err) {
      this.teardownMedia();
      this.started = false;
      // normalize so start() always rejects with an Error
      throw err ?? new Error("start() aborted: connection closed during handshake");
    }
    if (this.lifecycleEpoch !== epoch) return this.abortStart();

    if (this.enableAudio && this.mediaStream) {
      try {
        // surface worklet/context errors as `error` events, then call the user's hooks
        const userOnWorkletError = audioOpts.onWorkletError;
        const userOnContextStateChange = audioOpts.onContextStateChange;
        const wiredAudioOpts: typeof audioOpts = {
          ...audioOpts,
          onWorkletError: (err: unknown) => {
            this.emit("error", {
              title: "Audio worklet error",
              message: "The audio capture worklet threw and may have stopped streaming.",
              detail: describeError(err),
              kind: "audio",
              retriable: false,
            });
            try {
              userOnWorkletError?.(err);
            } catch {}
          },
          onContextStateChange: (state: string) => {
            if (state === "suspended" || state === "interrupted") {
              this.emit("error", {
                title: "Audio paused",
                message: `Microphone capture is ${state}. Audio may not be reaching the server.`,
                detail: `AudioContext.state=${state}`,
                kind: "audio",
                retriable: false,
              });
            }
            try {
              userOnContextStateChange?.(state);
            } catch {}
          },
        };
        this.audioPipeline = await createAudioPipeline(
          this.mediaStream,
          this.opts.workletUrl,
          wiredAudioOpts,
          (pcm16) => this.sendAudio(pcm16),
        );
      } catch (err) {
        await this.stop();
        throw err;
      }
      if (this.lifecycleEpoch !== epoch) return this.abortStart();
    }

    if (this.enableVideo && videoEl) {
      this.videoPipeline = startVideoPipeline(
        videoEl,
        videoOpts,
        () => this.ws?.bufferedAmount ?? 0,
        () => this.isConnected,
        (jpeg) => this.sendVideo(jpeg),
        () => {
          this.skippedVideo++;
        },
      );
    }

    // Backgrounded tabs are the most common cause of unclean disconnects:
    // Chrome clamps setInterval to ~1Hz when a tab loses focus and AudioContext
    // can be suspended outright, so we end up sending almost no media and the
    // server's stall watchdog (or an intermediate proxy) eventually drops the
    // socket. Surface a clear warning the moment visibility flips so the user
    // sees something actionable before the disconnect lands.
    if (typeof document !== "undefined" &&
        typeof document.addEventListener === "function") {
      this.visibilityHandler = () => {
        if (document.visibilityState === "hidden" && this.isConnected) {
          this.emit("error", {
            title: "Tab Hidden",
            message: "Browsers throttle audio and video when this tab is in the background. Keep the tab visible to stay connected.",
            detail: null,
            kind: "environment",
            retriable: false,
          });
        }
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);
    }
  }

  async stop(): Promise<void> {
    // Advance the generation FIRST so a start() awaiting mid-startup sees the
    // change at its next checkpoint and aborts instead of resuming into a live
    // session on a client the caller believes is stopped
    this.lifecycleEpoch++;
    // set stopping FIRST so an in-flight onclose/backoff bails out of reconnect
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnecting = false;
    this.reconnectAttempt = 0;
    if (this.visibilityHandler &&
        typeof document !== "undefined" &&
        typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
    }
    this.visibilityHandler = null;
    if (this.videoPipeline) {
      this.videoPipeline.stop();
      this.videoPipeline = null;
    }
    if (this.audioPipeline) {
      await this.audioPipeline.close();
      this.audioPipeline = null;
    }
    this.teardownMedia();
    this.stopHeartbeat();
    if (this.ws) {
      try {
        this.ws.close(1000, "client stop");
      } catch {}
      this.ws = null;
    }
    this.started = false;
    this.warmedUp = false;
    this.sessionId = null;
    this.micMuted = false;
    this.feedBuffer = new Float32Array(0);
    this.feedResampler = null;
    // leave stopping=true; start() resets it. A reconnect in-flight during
    // stop() must keep seeing stopping=true until a fresh start().
  }

  /**
   * Release whatever the aborted start() acquired up to its current checkpoint
   * and reject. 
   */
  private async abortStart(): Promise<never> {
    if (this.audioPipeline) {
      await this.audioPipeline.close();
      this.audioPipeline = null;
    }
    this.stopHeartbeat();
    if (this.ws) {
      try {
        this.ws.close(1000, "client stop");
      } catch {}
      this.ws = null;
    }
    this.teardownMedia();
    this.started = false;
    throw new Error("start() aborted: stop() was called while starting");
  }

  mute(): void {
    this.micMuted = true;
    this.sendControl({ action: "mute" });
  }

  unmute(): void {
    this.micMuted = false;
    this.sendControl({ action: "unmute" });
  }

  /** Push external audio (requires enableAudio:false); resampled + re-chunked to 16 kHz/100 ms */
  feedAudio(
    audio: Int16Array | Float32Array | ArrayBuffer | ArrayBufferView,
    sampleRate: number = TARGET_SAMPLE_RATE,
  ): void {
    if (this.enableAudio) {
      throw new Error(
        "feedAudio() requires enableAudio:false — the SDK is capturing its own mic",
      );
    }
    if (!this.started) throw new Error("call start() before feedAudio()");

    let samples = toFloat32Mono(audio);
    if (samples.length === 0) return;
    if (sampleRate !== TARGET_SAMPLE_RATE) {
      // One stateful resampler per input rate, so chunk sizes don't matter.
      if (this.feedResampler?.fromRate !== sampleRate) {
        this.feedResampler = new StreamResampler(sampleRate, TARGET_SAMPLE_RATE);
      }
      samples = this.feedResampler.process(samples);
    }

    const combined = new Float32Array(this.feedBuffer.length + samples.length);
    combined.set(this.feedBuffer);
    combined.set(samples, this.feedBuffer.length);

    let offset = 0;
    while (combined.length - offset >= SEND_INTERVAL_SAMPLES) {
      const chunk = combined.subarray(offset, offset + SEND_INTERVAL_SAMPLES);
      offset += SEND_INTERVAL_SAMPLES;
      // .buffer widens to ArrayBufferLike on TS 5.7+; it's a real ArrayBuffer at runtime
      this.sendAudio(floatToPcm16(chunk).buffer as ArrayBuffer);
    }
    this.feedBuffer = combined.slice(offset);
  }

  /** Push an external JPEG frame (requires enableVideo:false) */
  feedVideo(jpeg: Blob | ArrayBuffer | ArrayBufferView): void {
    if (this.enableVideo) {
      throw new Error(
        "feedVideo() requires enableVideo:false — the SDK is capturing its own camera",
      );
    }
    if (!this.started) throw new Error("call start() before feedVideo()");

    if (jpeg instanceof Blob) {
      jpeg
        .arrayBuffer()
        .then((buf) => this.sendVideo(buf))
        .catch(() => {});
      return;
    }
    const buf =
      jpeg instanceof ArrayBuffer
        ? jpeg
        : jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength);
    this.sendVideo(buf as ArrayBuffer);
  }

  markResponding(responding: boolean): void {
    this.sendControl({
      action: responding ? "responding_start" : "responding_stop",
    });
  }

  /**
   * No reply will play for this turn (empty transcript, STT error, your own
   * filter, or a reply that failed or was cancelled before any audio): SAA
   * stops holding the user's next utterance for it. Pass the turn's
   * `serverTurnReadyTsMs`. Returns false without sending for a null
   * timestamp (an older server) or a closed socket; nothing is queued.
   */
  noReply(turnTsMs: number | null, reason?: string): boolean {
    if (typeof turnTsMs !== "number" || !Number.isFinite(turnTsMs)) return false;
    const msg: Record<string, unknown> = { action: "no_reply", turn_ts_ms: turnTsMs };
    if (reason) msg.reason = reason;
    return this.sendControl(msg);
  }

  setThreshold(value: number): void {
    const next = clamp01(value);
    this.threshold = next;
    this.sendControl({ action: "set_threshold", value: next });
  }

  /**
   * Utterance handling: feed back what the assistant actually said, as spoken.
   * This is needed for the classifier, so call this after every assistant response. 
   * Returns false when the socket is not open
   */
  addAssistantTurn(text: string): boolean {
    const line = (text ?? "").trim();
    if (!line) return false;
    return this.sendControl({ action: "utterance_assistant_turn", text: line });
  }

  /** Utterance handling: the one-sided class-1 decision threshold in (0, 1]. */
  setUtteranceThreshold(value: number): void {
    const next = Math.min(1, Math.max(0.001, value));
    this.sendControl({ action: "utterance_set_threshold", value: next });
  }

  /** Utterance handling: forget the dialogue history (a new conversation). */
  clearUtteranceHistory(): void {
    this.sendControl({ action: "utterance_clear_history" });
  }

  /**
   * Forward a batch of browser log entries to the server. Prefers the live WS
   * (control frame); when it's closed, dispatches a best-effort HTTP beacon to
   * the resolved origin's /client_log. Returns true if dispatched either way.
   *
   * shape (flexible)
   *   { ts, wallclock_ts, level, category, msg, stack?, context?, count? }
   */
  sendClientLog(entries: ReadonlyArray<Record<string, unknown>>): boolean {
    if (!entries || entries.length === 0) return true;  // nothing to do, considered success

    if (this.sendControl({ action: "client_log", entries })) return true;

    // WS closed (or send threw) — fall back to an HTTP beacon.
    if (!this.httpOrigin) return false;
    const endpoint = `${this.httpOrigin}/client_log`;
    const body = JSON.stringify({ entries });

    // navigator.sendBeacon survives page unload but can't set headers, so the
    // bearer token rides along only on the fetch path.
    try {
      const beacon =
        typeof navigator !== "undefined" &&
        typeof navigator.sendBeacon === "function";
      if (beacon) {
        const blob = new Blob([body], { type: "application/json" });
        if (navigator.sendBeacon(endpoint, blob)) return true;
      }
    } catch {}

    try {
      if (typeof fetch === "function") {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (this.opts.token) headers["Authorization"] = `Bearer ${this.opts.token}`;
        // keepalive lets the POST outlive an unloading page
        void fetch(endpoint, { method: "POST", keepalive: true, headers, body }).catch(() => {});
        return true;
      }
    } catch {}

    return false;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  private teardownMedia(): void {
    if (this.mediaStream) {
      // only stop tracks we created
      if (this.ownsStream) {
        for (const t of this.mediaStream.getTracks()) t.stop();
      }
      this.mediaStream = null;
    }
    this.ownsStream = true;
  }

  /**
   * Resolve `opts.url` to a concrete `wss://…/ws` URL.
   *
   * - `ws(s)://…` is treated as a direct backend URL — returned as-is.
   * - `http(s)://…` is treated as a broker base URL — POST /allocate
   *   with the bearer token, return the wss URL the broker hands back.
   *
   * `start()` calls this once per WS connect, so reconnects pick a fresh
   * least-loaded backend each time.
   */
  private async resolveWsUrl(): Promise<string> {
    const url = this.opts.url ?? DEFAULT_SERVER_URL;
    // after a video stall, audio_only overrides an explicit profile and the URL's
    const serverProfile = this.videoOff ? "audio_only" : this.opts.serverProfile;
    if (url.startsWith("ws://") || url.startsWith("wss://")) {
      //  bake the server_profile into the query (the backend
      // /ws reads it); precedence handled in applyServerProfileToWsUrl.
      const resolved = applyInterruptsToWsUrl(
        applyUtteranceHandlingToWsUrl(
          applyServerProfileToWsUrl(url, serverProfile, this.enableVideo),
          this.opts.utteranceHandling === true,
        ),
        this.opts.interrupts === true,
      );
      this.httpOrigin = wsUrlToHttpOrigin(resolved);
      return resolved;
    }
    const allocateUrl = `${url.replace(/\/$/, "")}/allocate`;
    const headers: Record<string, string> = {};
    if (this.opts.token) {
      headers["Authorization"] = `Bearer ${this.opts.token}`;
    }
    // broker bakes the selector into the wss URL it hands back; empty body =
    // legacy default profile.
    const body = allocateBody(
      serverProfile, this.enableVideo, this.opts.utteranceHandling === true,
      this.opts.interrupts === true,
    );
    if (body) headers["Content-Type"] = "application/json";
    const r = await fetch(allocateUrl, { method: "POST", headers, body });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(
        `broker /allocate failed: HTTP ${r.status} ${body || r.statusText}`,
      );
    }
    const payload = (await r.json()) as { url?: string };
    if (!payload.url) {
      throw new Error("broker /allocate returned no url");
    }
    this.httpOrigin = wsUrlToHttpOrigin(payload.url);
    return payload.url;
  }

  private async connectWS(): Promise<void> {
    const url = await this.resolveWsUrl();
    return new Promise((resolve, reject) => {
      const protocols = this.opts.token ? [this.opts.token] : undefined;
      const ws = new WebSocket(url, protocols);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      let settled = false;

      ws.onopen = () => {
        // A socket that is no longer this client's current socket should not be used
        if (this.ws !== ws) return;
        this.wsOpenedAt = performance.now();
        this.sentAudio = 0;
        this.sentVideo = 0;
        this.skippedVideo = 0;
        this.lastPongAt = this.wsOpenedAt;
        this.stallEmitted = false;
        this.startHeartbeat();
        this.emit("connected");
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.onmessage = (e) => {
        // Ignore frames from a superseded/closed socket — only the current
        // socket's messages drive session state.
        if (this.ws !== ws) return;
        if (typeof e.data !== "string") return;
        let msg: ServerMessage;
        try {
          msg = JSON.parse(e.data) as ServerMessage;
        } catch {
          return;
        }
        if (msg.type === "pong") {
          this.lastPongAt = performance.now();
          this.stallEmitted = false;
          if (typeof msg.client_ts === "number") {
            this.lastRttMs = this.lastPongAt - msg.client_ts;
          }
          return;
        }
        this.handleServerMessage(msg);
      };

      ws.onerror = () => {
        // Browser hides details; rely on onclose for the real reason.
      };

      ws.onclose = (e) => {
        // stop() fire-and-forgets ws.close() and a later start() assigns a new
        // socket; this old socket's onclose still fires asynchronously. 
        // when this.ws === ws (normal close) or this.ws === null (close arriving
        // after stop() already nulled it), run the body as before.
        if (this.ws !== ws && this.ws !== null) {
          if (!settled) {
            settled = true;
            reject(buildCloseError(e.code, e.reason, e.wasClean));
          }
          return;
        }

        this.stopHeartbeat();
        this.ws = null;

        // a failed INITIAL handshake rejects out of start() — never reconnect
        if (!settled) {
          settled = true;
          reject(buildCloseError(e.code, e.reason, e.wasClean));
          return;
        }

        // A newer server already sent a coded error for this (see
        // handleServerMessage); an older one sends only the close. Either way
        // the reconnect goes audio-only
        if (e.code === 1011 && e.reason === VIDEO_STALL_REASON) {
          this.videoFallback(null, `close code ${e.code} (${e.reason})`, e.code);
        }

        // unclean mid-session drop is the lifecycle event; always emit it
        this.emit("disconnected", {
          code: e.code,
          reason: e.reason || "",
          wasClean: e.wasClean,
        });

        const code = normalizeCloseCode(e.code);
        const willReconnect =
          this.autoReconnect && !this.stopping && isRetriableCode(code);

        // B8: suppress the scary error when we're about to reconnect — let
        // reconnecting/reconnected tell the story. Otherwise emit it.
        if (!willReconnect) {
          const err = buildCloseError(e.code, e.reason, e.wasClean);
          if (err) this.emit("error", err);
        }

        if (willReconnect) this.scheduleReconnect(code);
      };
    });
  }

  /**
   * Schedule a backoff reconnect after an unclean mid-session drop. Single-
   * threaded: a setTimeout sleep (interruptible by stop()) then a fresh
   * connectWS(). Re-resolves the URL each attempt so the broker can re-pick a
   * least-loaded backend. Persistent mic/cam/heartbeat pipelines read `this.ws`
   * live, so they pause during the gap and resume on the new socket.
   */
  private scheduleReconnect(lastCode: number): void {
    if (this.reconnecting || this.stopping) return;
    this.reconnecting = true;

    const attemptOnce = () => {
      if (this.stopping) {
        this.reconnecting = false;
        return;
      }
      const k = this.reconnectAttempt;
      const delaySec = Math.random() * Math.min(RECONNECT_CAP_S, RECONNECT_BASE_S * 2 ** k);
      this.emit("reconnecting", {
        attempt: k + 1,
        delaySec,
        lastCode,
      });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (this.stopping) {
          this.reconnecting = false;
          return;
        }
        this.connectWS().then(
          () => {
            // stop() may have landed while connecting — tear the fresh socket
            // down rather than bring it up on a stopped client
            if (this.stopping) {
              this.reconnecting = false;
              try { this.ws?.close(1000, "client stop"); } catch {}
              this.ws = null;
              return;
            }
            // onopen already fired; the started-handler resync re-applies state
            const attempts = this.reconnectAttempt + 1;
            this.reconnectAttempt = 0;
            this.reconnecting = false;
            this.emit("reconnected", { attempts });
          },
          () => {
            // failed connect — back off and try again until stopped
            this.reconnectAttempt += 1;
            this.reconnecting = false;
            this.scheduleReconnect(lastCode);
          },
        );
      }, delaySec * 1000);
    };

    attemptOnce();
  }

  private handleServerMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case "prediction": {
        // Prefer the server's display_class (e.g. low-conf class-2 relabelled
        // to class-1). Falls back to raw `class` for older servers.
        const cls = msg.display_class ?? msg.class ?? 0;
        const conf = msg.confidence ?? 0;
        this.emit("prediction", {
          cls,
          rawCls: typeof msg.class === "number" ? msg.class : null,
          confidence: conf,
          source: msg.source,
          numFaces: msg.num_faces,
          responding: msg.responding ?? msg.source === "ai_responding",
        });
        break;
      }
      case "vad":
        this.emit("vad", {
          probability: msg.probability,
          isSpeech: msg.is_speech,
        });
        break;
      case "state":
        this.emit("state", { state: msg.state });
        break;
      case "turn_ready":
        this.emit("turnReady", {
          audioBase64: msg.audio_base64,
          audioPcm16: base64ToInt16(msg.audio_base64),
          durationSec: msg.duration,
          // Server-clock emit stamp
          serverTurnReadyTsMs: typeof (msg as any).server_turn_ready_ts_ms === "number"
            ? (msg as any).server_turn_ready_ts_ms : null,
          frames: (msg.frames ?? []).map((f) => ({
            tsOffsetS: f.ts_offset_s,
            imageBase64: f.image_base64,
          })),
          context: typeof msg.context === "string" ? msg.context : null,
        });
        break;
      case "started":
        if (typeof msg.session_id === "string") {
          this.sessionId = msg.session_id;
        }
        this.emit("started", {
          sessionId: typeof msg.session_id === "string" ? msg.session_id : null,
          interrupts: typeof msg.interrupts === "boolean" ? msg.interrupts : null,
        });
        // `started` only means the model is loaded and session has started.
        // Re-push threshold + mute here so a reconnected session restores state
        // uniformly with the initial one (no separate resync path).
        this.sendControl({ action: "set_threshold", value: this.threshold });
        if (this.micMuted) this.sendControl({ action: "mute" });
        break;
      case "warmup_complete":
        if (!this.warmedUp) {
          this.warmedUp = true;
          this.emit("warmupComplete");
        }
        break;
      case "config":
        if (typeof msg.model_class2_threshold === "number") {
          this.threshold = msg.model_class2_threshold;
          this.emit("config", {
            modelClass2Threshold: msg.model_class2_threshold,
          });
        }
        if (msg.interrupts === false) {
          this.emit("interruptsOff", {
            reason: typeof msg.reason === "string" ? msg.reason : "",
          });
        }
        break;
      case "interrupt":
        this.emit("interrupt", {
          fadeMs: typeof msg.fade_ms === "number" ? msg.fade_ms : 500,
          confidence: typeof msg.confidence === "number" ? msg.confidence : 0.85,
        });
        break;
      case "interjection":
        // Server's InterjectionDetector fired the P3 pattern (humans were
        // chatting then went quiet, faces still in frame). Route the
        // recent conversation audio to the LLM with a per-reason system
        // instruction asking for a brief volunteer. SDK already self-
        // marked its cooldown clock — no ack needed upstream.
        this.emit("interjection", {
          reason: msg.reason,
          audioBase64: msg.audio_base64,
          audioPcm16: base64ToInt16(msg.audio_base64),
          durationSec: msg.duration_s,
        });
        break;
      case "utterance_ended":
        this.emit("utteranceEnded", {
          seq: msg.seq,
          text: msg.text ?? "",
          prediction: msg.prediction === 1 || msg.prediction === 2 ? msg.prediction : null,
          confidence: typeof msg.confidence === "number" ? msg.confidence : null,
          decision: msg.decision === "not_respond" ? "not_respond" : "respond",
          reason: msg.reason ?? "scored",
          startS: msg.start_s,
          endS: msg.end_s,
          truncated: msg.truncated === true,
          assistantTurns: msg.assistant_turns ?? 0,
          preview: msg.preview === true,
          latencyMs: typeof msg.latency_ms === "number" ? msg.latency_ms : null,
          audioBase64: typeof msg.audio_base64 === "string" ? msg.audio_base64 : null,
          audioPcm16: typeof msg.audio_base64 === "string" ? base64ToInt16(msg.audio_base64) : null,
        });
        break;
      case "utterance_config":
        this.emit("utteranceConfig", {
          enabled: msg.enabled === true,
          class1Threshold: typeof msg.class1_threshold === "number" ? msg.class1_threshold : 0.97,
          preview: msg.preview !== false,
          reason: typeof msg.reason === "string" ? msg.reason : null,
        });
        break;
      case "error":
        if (typeof msg.code === "string" && VIDEO_STALL_TITLES.has(msg.code)) {
          this.videoFallback(msg.code, msg.message || null);
          break;
        }
        this.emit("error", {
          title: "Server Error",
          message: msg.message,
          detail: msg.detail ?? null,
          kind: "server",
          retriable: false,
        });
        break;
    }
  }

  /**
   * The server got no usable video on a profile that needs it, and closes the
   * socket. Stop sending video (camera and fed frames) so the reconnect asks
   * for audio_only; the caller's video setting returns on the next start().
   * Runs once per start().
   */
  private videoFallback(serverCode: string | null, detail: string | null, closeCode?: number): void {
    if (this.videoOff || this.stopping) return;
    this.videoOff = true;
    this.enableVideo = false;
    if (this.videoPipeline) {
      this.videoPipeline.stop();
      this.videoPipeline = null;
    }
    // turn the camera off too, unless the caller owns the stream
    if (this.mediaStream && this.ownsStream) {
      for (const t of this.mediaStream.getVideoTracks()) t.stop();
    }
    // a close-only server doesn't say which; this socket's own count does
    const code =
      serverCode && VIDEO_STALL_TITLES.has(serverCode)
        ? serverCode
        : this.sentVideo > 0 ? "video_stall" : "no_video";
    const cause =
      code === "no_video"
        ? "The server received no video frames."
        : "Video frames stopped reaching the server.";
    const err: AttentionEventMap["error"] = {
      title: VIDEO_STALL_TITLES.get(code) ?? "Video stalled",
      message:
        cause +
        (this.autoReconnect ? " Reconnecting audio-only." : " Video stays off until the next start()."),
      detail,
      kind: "video",
      retriable: true,
    };
    if (closeCode !== undefined) err.code = closeCode;
    this.emit("error", err);
  }

  private sendAudio(pcm16: ArrayBuffer): void {
    if (!this.isConnected) return;
    try {
      this.ws!.send(frameBinary(MSG_AUDIO, pcm16));
      this.sentAudio++;
    } catch {
      // Connection is mid-close; drop silently.
    }
  }

  private sendVideo(jpeg: ArrayBuffer): void {
    // after a video stall the session is audio-only: fed frames are dropped too
    if (this.videoOff || !this.isConnected) {
      this.skippedVideo++;
      return;
    }
    try {
      this.ws!.send(frameBinary(MSG_VIDEO, jpeg));
      this.sentVideo++;
    } catch {
      this.skippedVideo++;
    }
  }

  private sendControl(data: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (!this.isConnected) return;
      if (
        this.lastPongAt &&
        performance.now() - this.lastPongAt > WS_PONG_TIMEOUT_MS
      ) {
        // emit at most once per stall episode (latch reset on pong/open)
        if (!this.stallEmitted) {
          this.stallEmitted = true;
          this.emit("error", {
            title: "Connection Stalled",
            message: "No pong received within timeout window.",
            detail: `${((performance.now() - this.lastPongAt) / 1000).toFixed(1)}s since last pong`,
            kind: "transport",
            retriable: true,
          });
          // force the half-open socket closed so reconnect/teardown takes over
          try {
            this.ws?.close(4000, "stall");
          } catch {}
        }
        return; // stop pinging a dead socket
      }
      this.lastPingAt = performance.now();
      this.sendControl({ action: "ping", ts: this.lastPingAt });
    }, WS_PING_INTERVAL_MS);

    this.statsTimer = setInterval(() => {
      if (!this.isConnected) return;
      this.emit("stats", {
        rttMs: this.lastRttMs,
        bufferedAmount: this.ws?.bufferedAmount ?? 0,
        sentVideo: this.sentVideo,
        skippedVideo: this.skippedVideo,
        sentAudio: this.sentAudio,
        uptimeMs: this.wsOpenedAt ? performance.now() - this.wsOpenedAt : 0,
      });
    }, WS_STATS_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function describeError(err: unknown): string {
  if (!err) return "unknown";
  if (err instanceof Error) return err.message || err.name || "Error";
  if (typeof err === "string") return err;
  if (typeof err === "object" && err && "type" in err) {
    return `Event<${String((err as { type: unknown }).type)}>`;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

// getUserMedia rejections where recovery is possible by dropping to an audio-only session
const RECOVERABLE_CAMERA_ERROR_NAMES = new Set([
  "NotFoundError",
  "NotAllowedError",
  "NotReadableError",
  "OverconstrainedError",
  "AbortError",
  "SecurityError",
]);

function isRecoverableCameraError(err: unknown): boolean {
  if (err && typeof err === "object" && "name" in err) {
    return RECOVERABLE_CAMERA_ERROR_NAMES.has(
      String((err as { name: unknown }).name),
    );
  }
  return false;
}

function describeCameraError(err: unknown): string {
  if (err && typeof err === "object") {
    const o = err as { name?: unknown; message?: unknown };
    const name = typeof o.name === "string" ? o.name : "";
    const message = typeof o.message === "string" ? o.message : "";
    if (name && message) return `${name}: ${message}`;
    if (name) return name;
    if (message) return message;
  }
  return describeError(err);
}

function buildCloseError(
  code: number,
  reason: string,
  wasClean: boolean,
): AttentionEventMap["error"] | null {
  if (code === 1000) return null;
  if (code === 1008)
    return {
      title: "Auth Failed",
      message: "Server rejected the auth token.",
      detail: reason || `close code ${code}`,
      code,
      kind: "auth",
      retriable: false,
    };
  if (code === 1013)
    return {
      title: "Rate Limited",
      message: "Throttled by server — try again shortly.",
      detail: reason || `close code ${code}`,
      code,
      kind: "rate_limit",
      retriable: true,
    };
  if (code === 1006 || code === 0)
    return {
      title: "Connection Failed",
      message: "Could not reach the server.",
      detail: `The server may be down or unreachable. (close code ${code})`,
      code,
      kind: "transport",
      retriable: true,
    };
  if (!wasClean)
    return {
      title: "Disconnected",
      message: "Connection lost unexpectedly.",
      detail: `code=${code} reason=${reason || "none"}`,
      code,
      kind: "transport",
      retriable: true,
    };
  return null;
}

function normalizeCloseCode(code: number): number {
  // code=0 / no-code sentinel normalizes to the abnormal-closure code 1006
  return code === 0 ? 1006 : code;
}

function isRetriableCode(code: number): boolean {
  return !FATAL_CLOSE_CODES.has(code);
}

function wsUrlToHttpOrigin(wsUrl: string): string | null {
  try {
    const u = new URL(wsUrl);
    u.protocol = u.protocol === "wss:" ? "https:" : "http:";
    return u.origin;
  } catch {
    return null;
  }
}
