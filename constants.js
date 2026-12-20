(function (global) {
  const MSG = Object.freeze({
    START_SESSION: "START_SESSION",
    STOP_SESSION: "STOP_SESSION",
    APPLY_SETTINGS: "APPLY_SETTINGS",
    GET_STATUS: "GET_STATUS",
    GET_DIAGNOSTICS: "GET_DIAGNOSTICS",
    START: "START",
    STOP: "STOP",
    STATE: "STATE",
    ERROR: "ERROR",
    OFFSCREEN_STATE: "OFFSCREEN_STATE",
    OFFSCREEN_ERROR: "OFFSCREEN_ERROR",
    OFFSCREEN_TRANSCRIPT: "OFFSCREEN_TRANSCRIPT",
    OFFSCREEN_CLEAR_INTERIM: "OFFSCREEN_CLEAR_INTERIM",
    DG_TRANSCRIPT: "DG_TRANSCRIPT",
    // Wire values for the committer's `action` field.
    TRANSCRIPT_GROW: "GROW",
    TRANSCRIPT_REVISE: "REVISE",
    TRANSCRIPT_FINAL: "FINAL",
    TRANSCRIPT_INTERIM: "INTERIM",
    CLEAR_INTERIM: "CLEAR_INTERIM",
    CLEAR_ALL: "CLEAR_ALL",
    RESET_OVERLAY: "RESET_OVERLAY",
    PCM_CHUNK: "PCM_CHUNK"
  });

  const STATE = Object.freeze({
    IDLE: "idle",
    CREATING_OFFSCREEN: "creating_offscreen",
    LOADING_VAD: "loading_vad",
    LOADING_MODEL: "loading_model",
    AWAITING_CAPTURE_PERMISSION: "awaiting_capture_permission",
    CAPTURING: "capturing",
    LISTENING: "listening",
    STOPPING: "stopping",
    ERROR: "error"
  });

  const DEFAULTS = Object.freeze({
    lines: 3,
    fontSize: 32,
    opacity: 0.60,
    showInterim: true,
    hotwords: "",
    chunkMs: 25
  });

  const STORAGE_KEYS = Object.freeze({
    OVERLAY_LINES: "overlay.lines",
    OVERLAY_FONT_SIZE: "overlay.fontSize",
    OVERLAY_OPACITY: "overlay.opacity",
    OVERLAY_SHOW_INTERIM: "overlay.showInterim",
    OVERLAY_HOTWORDS: "overlay.hotwords",
    OVERLAY_POSITION: "overlay.position",
    SW_STATE: "sw.state",
    SW_TAB_ID: "sw.tabId",
    SW_OVERLAY_CONFIG: "sw.overlayConfig",
    SW_BOOT_ID: "sw.bootId",
    SW_UPDATED_AT: "sw.updatedAt",
    SW_BOOTS: "sw.boots",
    SW_LAST_ERROR: "sw.lastError",
    SW_PENDING_FINALS: "sw.pendingFinals"
  });

  const SESSION_DIAGNOSTIC_KEYS = Object.freeze([
    STORAGE_KEYS.SW_STATE,
    STORAGE_KEYS.SW_TAB_ID,
    STORAGE_KEYS.SW_BOOT_ID,
    STORAGE_KEYS.SW_UPDATED_AT,
    STORAGE_KEYS.SW_BOOTS,
    STORAGE_KEYS.SW_LAST_ERROR
  ]);

  const LIVE_SUBS = Object.freeze({
    MSG,
    STATE,
    DEFAULTS,
    STORAGE_KEYS,
    SESSION_DIAGNOSTIC_KEYS
  });

  global.LIVE_SUBS = LIVE_SUBS;
  if (typeof module !== "undefined" && module.exports) module.exports = LIVE_SUBS;
})(globalThis);
