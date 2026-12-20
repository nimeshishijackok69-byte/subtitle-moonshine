import "./constants.js";
import "./diagnostics.js";

const { MSG, STATE, STORAGE_KEYS } = globalThis.LIVE_SUBS;
const DIAG = globalThis.LIVE_DIAG;
DIAG.install();
const OFFSCREEN_DOCUMENT = "offscreen.html";
const OFFSCREEN_TEARDOWN_ALARM = "offscreen-teardown";
const OVERLAY_RETRY_COOLDOWN_MS = 5000;

// ─── Diagnostics state mirror ───────────────────────────────────────
// MV3 terminates this worker after ~30 s idle, and currentState/activeTabId
// live in module memory. Mirroring to storage.session keeps the state, target
// tab, overlay settings, and last error alive across worker restarts.
let workerBoots = 0;
const bootCountReady = chrome.storage.session
  .get(STORAGE_KEYS.SW_BOOTS)
  .then((stored) => {
    workerBoots = Number(stored[STORAGE_KEYS.SW_BOOTS] || 0) + 1;
    return chrome.storage.session.set({ [STORAGE_KEYS.SW_BOOTS]: workerBoots });
  })
  .catch(() => {});

function mirrorState() {
  return chrome.storage.session
    .set({
      [STORAGE_KEYS.SW_STATE]: currentState,
      [STORAGE_KEYS.SW_TAB_ID]: activeTabId,
      [STORAGE_KEYS.SW_OVERLAY_CONFIG]: lastOverlayConfig,
      [STORAGE_KEYS.SW_BOOT_ID]: DIAG.bootId,
      [STORAGE_KEYS.SW_UPDATED_AT]: Date.now()
    })
    .catch(() => {});
}

function mirrorError(error) {
  if (!error) {
    return chrome.storage.session.remove(STORAGE_KEYS.SW_LAST_ERROR).catch(() => {});
  }
  return chrome.storage.session.set({ [STORAGE_KEYS.SW_LAST_ERROR]: error }).catch(() => {});
}

let offscreenMutex = Promise.resolve();
let creatingOffscreen = false;
let activeTabId = null;
let currentState = STATE.IDLE;
let sessionWarning = "";
let lastOverlayConfig = null;
let lastTabMessageError = "";
let reportedOverlayAccessTab = null;
let overlayBlockedTab = null;
let overlayBlockedUntil = 0;
const MAX_PENDING_FINALS = 8;
let pendingFinals = [];
let startingSession = false;
let lifecycleMutex = Promise.resolve();

function withLifecycleLock(task) {
  const run = lifecycleMutex.then(task, task);
  lifecycleMutex = run.then(() => {}, () => {});
  return run;
}

function persistPendingFinals() {
  if (!pendingFinals.length) {
    return chrome.storage.session.remove(STORAGE_KEYS.SW_PENDING_FINALS).catch(() => {});
  }
  return chrome.storage.session
    .set({ [STORAGE_KEYS.SW_PENDING_FINALS]: pendingFinals.slice(-MAX_PENDING_FINALS) })
    .catch(() => {});
}

function clearPendingFinals() {
  pendingFinals = [];
  persistPendingFinals();
}

function queuePendingFinal(tabId, event) {
  if (!event || event.action !== MSG.TRANSCRIPT_FINAL || !event.text) return;
  if (event.lineId && pendingFinals.some((item) => item.tabId === tabId && item.event.lineId === event.lineId)) {
    return;
  }
  pendingFinals.push({ tabId, event });
  if (pendingFinals.length > MAX_PENDING_FINALS) {
    pendingFinals.splice(0, pendingFinals.length - MAX_PENDING_FINALS);
  }
  persistPendingFinals();
}

function toTranscriptPayload(event) {
  return {
    type: MSG.DG_TRANSCRIPT,
    action: event.action,
    lineId: event.lineId,
    isFinal: event.isFinal,
    text: event.text,
    tail: event.tail,
    ts: event.ts,
    telemetry: event.telemetry
  };
}

let flushFinalsMutex = Promise.resolve();

function withFlushFinalsLock(task) {
  const run = flushFinalsMutex.then(task, task);
  flushFinalsMutex = run.then(() => {}, () => {});
  return run;
}

async function flushPendingFinalsUnlocked(tabId, sendFn, skipLineId = null) {
  let changed = false;
  while (pendingFinals.length > 0 && pendingFinals[0].tabId === tabId) {
    const head = pendingFinals[0];
    if (skipLineId && head.event.lineId === skipLineId) {
      pendingFinals.shift();
      changed = true;
      continue;
    }
    const ok = await sendFn(toTranscriptPayload(head.event));
    if (!ok) {
      if (changed) persistPendingFinals();
      return false;
    }
    if (pendingFinals[0] === head) {
      pendingFinals.shift();
      changed = true;
    }
  }
  if (changed) persistPendingFinals();
  return true;
}
let startEpoch = 0;
const OFFSCREEN_KEEP_WARM_MS = 5 * 60 * 1000;
let offscreenTeardownTimer = null;

function withOffscreenLock(task) {
  const run = offscreenMutex.then(task, task);
  offscreenMutex = run.then(() => {}, () => {});
  return run;
}

async function hydrateState() {
  try {
    const stored = await chrome.storage.session.get([
      STORAGE_KEYS.SW_STATE,
      STORAGE_KEYS.SW_TAB_ID,
      STORAGE_KEYS.SW_OVERLAY_CONFIG,
      STORAGE_KEYS.SW_PENDING_FINALS
    ]);
    if (stored[STORAGE_KEYS.SW_OVERLAY_CONFIG] && !lastOverlayConfig) {
      lastOverlayConfig = stored[STORAGE_KEYS.SW_OVERLAY_CONFIG];
    }
    if (currentState !== STATE.IDLE) return;

    const savedState = stored[STORAGE_KEYS.SW_STATE];
    const savedTabId = stored[STORAGE_KEYS.SW_TAB_ID] ?? null;
    if (savedState && savedState !== STATE.IDLE) {
      if (await hasOffscreenDocument()) {
        activeTabId = savedTabId;
        currentState = savedState;
        const savedFinals = stored[STORAGE_KEYS.SW_PENDING_FINALS];
        if (Array.isArray(savedFinals) && savedFinals.length > 0) {
          pendingFinals = savedFinals.slice(-MAX_PENDING_FINALS);
        }
      } else if (savedState === STATE.ERROR) {
        currentState = STATE.ERROR;
        activeTabId = null;
        clearPendingFinals();
      } else {
        currentState = STATE.IDLE;
        activeTabId = null;
        clearPendingFinals();
        mirrorState();
      }
    }
  } catch {
    // Ignore storage failures during worker boot.
  }
}

const stateReady = hydrateState();

function scheduleOffscreenTeardown() {
  cancelOffscreenTeardown();
  if (chrome.alarms?.create) {
    chrome.alarms.create(OFFSCREEN_TEARDOWN_ALARM, {
      delayInMinutes: Math.max(1, OFFSCREEN_KEEP_WARM_MS / 60000)
    });
    return;
  }
  offscreenTeardownTimer = setTimeout(async () => {
    try {
      await stateReady;
      const live = await getLiveOffscreenStatus();
      if ((!live || (!live.hasSession && !live.starting && live.state === STATE.IDLE)) &&
          currentState === STATE.IDLE && !startingSession) {
        await closeOffscreenDocumentIfPresent({ onlyIfIdle: true });
      }
    } catch (err) {
      console.warn("[Offscreen] deferred teardown failed:", err);
    } finally {
      offscreenTeardownTimer = null;
    }
  }, OFFSCREEN_KEEP_WARM_MS);
}

function cancelOffscreenTeardown() {
  chrome.alarms?.clear?.(OFFSCREEN_TEARDOWN_ALARM)?.catch?.(() => {});
  if (offscreenTeardownTimer) {
    clearTimeout(offscreenTeardownTimer);
    offscreenTeardownTimer = null;
  }
}

chrome.alarms?.onAlarm?.addListener(async (alarm) => {
  if (alarm?.name !== OFFSCREEN_TEARDOWN_ALARM) return;
  try {
    await stateReady;
    const live = await getLiveOffscreenStatus();
    if ((!live || (!live.hasSession && !live.starting && live.state === STATE.IDLE)) &&
        currentState === STATE.IDLE && !startingSession) {
      await closeOffscreenDocumentIfPresent({ onlyIfIdle: true });
    }
  } catch (err) {
    console.warn("[Offscreen] deferred teardown failed:", err);
  }
});

async function getOffscreenContexts() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT);
  return chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl]
  });
}

async function hasOffscreenDocument() {
  const existingContexts = await getOffscreenContexts();
  return existingContexts.length > 0;
}

function ensureOffscreenDocument() {
  return withOffscreenLock(async () => {
    const existingContexts = await getOffscreenContexts();
    if (existingContexts.length > 0) {
      return;
    }
    creatingOffscreen = true;
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_DOCUMENT,
        reasons: [chrome.offscreen.Reason.DISPLAY_MEDIA],
        justification: "Capture shared tab audio and stream it to live transcription."
      });
    } finally {
      creatingOffscreen = false;
    }
  });
}

function closeOffscreenDocumentIfPresent(options = {}) {
  return withOffscreenLock(async () => {
    if (options.onlyIfIdle && (currentState !== STATE.IDLE || startingSession)) {
      return;
    }
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  });
}

async function getLiveOffscreenStatus() {
  if (!(await hasOffscreenDocument())) {
    if (!startingSession && !creatingOffscreen &&
        currentState !== STATE.IDLE && currentState !== STATE.ERROR &&
        currentState !== STATE.CREATING_OFFSCREEN) {
      currentState = STATE.IDLE;
      activeTabId = null;
      await mirrorState();
    }
    return null;
  }

  try {
    const status = await chrome.runtime.sendMessage({
      type: MSG.GET_STATUS,
      target: "offscreen"
    });

    if (!status?.ok) {
      return null;
    }

    currentState = status.state || currentState;
    activeTabId = status.tabId || activeTabId;
    if (!status.hasSession && !status.starting && currentState === STATE.IDLE) {
      activeTabId = null;
    }
    mirrorState();
    return status;
  } catch {
    return null;
  }
}

function getOverlayConfig(config) {
  return {
    lines: config.lines,
    fontSize: config.fontSize,
    opacity: config.opacity,
    showInterim: config.showInterim
  };
}

async function injectContentScript(tabId) {
  try {
    // Load overlay.css BEFORE executing contentScript.js so the overlay never
    // mounts unstyled or silently loses its stylesheet during a navigation race.
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["overlay.css"] });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [
        "constants.js",
        "contentScript.js"
      ]
    });
  } catch (error) {
    throw new Error(`Unable to inject subtitle overlay: ${error.message}`);
  }
}

async function sendToTab(tabId, message) {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, message);
    if (resp && resp.ok === false) {
      lastTabMessageError = resp.error || "Overlay rejected message.";
      return false;
    }
    if (message?.type === MSG.DG_TRANSCRIPT && resp && resp.rendered === false &&
        !resp.dismissed && !resp.deferred && !resp.stale) {
      lastTabMessageError = "Overlay failed to render transcript.";
      return false;
    }
    lastTabMessageError = "";
    return true;
  } catch (error) {
    lastTabMessageError = error.message;
    return false;
  }
}

async function ensureOverlayAndSend(tabId, message) {
  let delivered = await sendToTab(tabId, message);
  if (delivered) {
    return;
  }

  await injectContentScript(tabId);
  if (lastOverlayConfig) {
    await sendToTab(tabId, {
      type: MSG.APPLY_SETTINGS,
      config: lastOverlayConfig
    });
  }
  delivered = await sendToTab(tabId, message);

  if (!delivered) {
    const suffix = lastTabMessageError ? ` ${lastTabMessageError}` : "";
    throw new Error(`Subtitle overlay is unavailable in the target tab.${suffix}`);
  }
}

async function startSession({ tabId, config }) {
  await stateReady;
  cancelOffscreenTeardown();
  if (startingSession) {
    return {
      ok: false,
      error: "A start is already in progress. Click Stop, then start again."
    };
  }
  startingSession = true;
  const myStartEpoch = ++startEpoch;

  try {
    const liveStatus = await getLiveOffscreenStatus();
    if (startEpoch !== myStartEpoch) {
      return { ok: false, error: "Session start was cancelled." };
    }
    if (liveStatus?.starting && liveStatus.state !== STATE.ERROR) {
      const pickerOpen = Boolean(
        liveStatus.awaitingCapturePicker ||
        liveStatus.state === STATE.AWAITING_CAPTURE_PERMISSION ||
        liveStatus.state === STATE.STOPPING
      );
      return {
        ok: false,
        error: pickerOpen
          ? "A session start is already in progress. Finish or cancel the tab picker first."
          : "A session start is already in progress. Click Stop, then start again."
      };
    }
    if (liveStatus?.hasSession && liveStatus.state !== STATE.IDLE && liveStatus.state !== STATE.ERROR) {
      return {
        ok: false,
        error: "A session is already running. Click Stop, then start again."
      };
    }

    // Only close if corrupted in error state; keep warm document alive
    if (currentState === STATE.ERROR || liveStatus?.state === STATE.ERROR) {
      await closeOffscreenDocumentIfPresent();
      if (startEpoch !== myStartEpoch) {
        return { ok: false, error: "Session start was cancelled." };
      }
      activeTabId = null;
      currentState = STATE.IDLE;
      await mirrorState();
    }

    if (currentState !== STATE.IDLE) {
      return {
        ok: false,
        error: "A session is already running. Click Stop, then start again."
      };
    }

    const overlayConfig = getOverlayConfig(config);

    await mirrorError(null);
    reportedOverlayAccessTab = null;
    overlayBlockedTab = null;
    overlayBlockedUntil = 0;
    sessionWarning = "";
    clearPendingFinals();
    activeTabId = tabId;
    lastOverlayConfig = overlayConfig;
    currentState = STATE.CREATING_OFFSCREEN;
    await mirrorState();

    try {
      await Promise.all([
        ensureOverlayAndSend(tabId, {
          type: MSG.CLEAR_ALL,
          config: overlayConfig
        }),
        ensureOffscreenDocument()
      ]);

      if (startEpoch !== myStartEpoch) {
        if (currentState === STATE.CREATING_OFFSCREEN) {
          currentState = STATE.IDLE;
          activeTabId = null;
          await mirrorState();
          if (await hasOffscreenDocument().catch(() => false)) {
            scheduleOffscreenTeardown();
          }
        }
        return { ok: false, error: "Session start was cancelled." };
      }

      const startResp = await chrome.runtime.sendMessage({
        type: MSG.START,
        target: "offscreen",
        tabId,
        config
      });
      if (startResp && startResp.ok === false) {
        throw new Error(startResp.error || "Offscreen worker rejected start.");
      }
    } catch (error) {
      if (currentState === STATE.CREATING_OFFSCREEN) {
        currentState = STATE.IDLE;
        activeTabId = null;
        await mirrorState();
        if (await hasOffscreenDocument().catch(() => false)) {
          scheduleOffscreenTeardown();
        }
      }
      throw error;
    }

    return { ok: true };
  } finally {
    startingSession = false;
  }
}

async function stopSession() {
  startEpoch += 1;
  sessionWarning = "";
  clearPendingFinals();
  if (!(await hasOffscreenDocument())) {
    currentState = STATE.IDLE;
    activeTabId = null;
    await mirrorState();
    chrome.runtime.sendMessage({
      type: MSG.STATE,
      state: STATE.IDLE,
      warning: ""
    }).catch(() => {});
    return { ok: true };
  }

  await chrome.runtime.sendMessage({
    type: MSG.STOP,
    target: "offscreen"
  });
  return { ok: true };
}

// Collects the report from every context that still exists. The offscreen
// document is queried live but may already be gone (the error path closes it),
// so the mirrored copy in storage.session is what makes a post-mortem possible.
//
// Every step is isolated. A failing getContexts() or storage read must degrade
// one section, not reject the whole response, because the caller has no way to
// tell "the worker is broken" from "there is nothing to report".
async function collectDiagnostics() {
  await bootCountReady;

  let hasOffscreen = false;
  try {
    hasOffscreen = await hasOffscreenDocument();
  } catch (error) {
    DIAG.record("sw", "warn", `getContexts failed: ${error.message}`);
  }

  let offscreen = null;
  if (hasOffscreen) {
    try {
      offscreen = await chrome.runtime.sendMessage({
        type: MSG.GET_DIAGNOSTICS,
        target: "offscreen"
      });
    } catch (error) {
      DIAG.record("sw", "warn", `offscreen diagnostics unavailable: ${error.message}`);
    }
  }

  const stored = await chrome.storage.session
    .get([
      STORAGE_KEYS.SW_STATE,
      STORAGE_KEYS.SW_TAB_ID,
      STORAGE_KEYS.SW_BOOT_ID,
      STORAGE_KEYS.SW_UPDATED_AT,
      STORAGE_KEYS.SW_BOOTS,
      STORAGE_KEYS.SW_LAST_ERROR
    ])
    .catch((error) => {
      DIAG.record("sw", "warn", `session storage read failed: ${error.message}`);
      return {};
    });

  return {
    ok: true,
    serviceWorker: DIAG.snapshot(),
    offscreen: offscreen?.snapshot || null,
    offscreenStatus: offscreen?.status || null,
    hasOffscreen: Boolean(offscreen),
    stored: stored || {},
    workerBoots
  };
}

async function applySettings({ tabId, config }) {
  await stateReady;
  lastOverlayConfig = getOverlayConfig(config);
  mirrorState();

  const hasOffscreen = await hasOffscreenDocument().catch(() => false);
  if (hasOffscreen) {
    chrome.runtime.sendMessage({
      type: MSG.APPLY_SETTINGS,
      target: "offscreen",
      config
    }).catch(() => {});
  }

  // A running session owns the overlay. Before a session starts, update any
  // already-mounted overlay without forcing script injection or failing on hotword edits.
  if (activeTabId && currentState !== STATE.IDLE && currentState !== STATE.ERROR) {
    try {
      await ensureOverlayAndSend(activeTabId, {
        type: MSG.APPLY_SETTINGS,
        config: lastOverlayConfig
      });
    } catch (error) {
      if (!hasOffscreen) throw error;
    }
  } else if (tabId) {
    await sendToTab(tabId, {
      type: MSG.APPLY_SETTINGS,
      config: lastOverlayConfig
    });
  }

  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (chrome.runtime?.id && sender?.id !== chrome.runtime.id) {
    return false;
  }
  if (!message || message.target === "offscreen") {
    return false;
  }

  const run = async () => {
    await stateReady;
    switch (message.type) {
      case MSG.START_SESSION:
        return withLifecycleLock(() => startSession(message));

      case MSG.STOP_SESSION:
        return withLifecycleLock(() => stopSession());

      case MSG.APPLY_SETTINGS:
        return applySettings(message);

      case MSG.RESET_OVERLAY: {
        const targetTabId = activeTabId || message.tabId;
        overlayBlockedTab = null;
        overlayBlockedUntil = 0;
        if (targetTabId) {
          await ensureOverlayAndSend(targetTabId, { type: MSG.RESET_OVERLAY });
        }
        return { ok: true };
      }

      case MSG.GET_STATUS: {
        await getLiveOffscreenStatus();
        let lastError = null;
        if (currentState === STATE.ERROR) {
          const stored = await chrome.storage.session.get(STORAGE_KEYS.SW_LAST_ERROR).catch(() => ({}));
          lastError = stored[STORAGE_KEYS.SW_LAST_ERROR] || null;
        }
        return {
          ok: true,
          state: currentState,
          tabId: activeTabId,
          warning: sessionWarning,
          lastError
        };
      }

      case MSG.GET_DIAGNOSTICS:
        return collectDiagnostics();

      case MSG.OFFSCREEN_STATE:
        return withLifecycleLock(async () => {
          // Never allow a late STOPPING state transition to overwrite ERROR.
          if (currentState === STATE.ERROR && message.state === STATE.STOPPING) {
            return { ok: true };
          }
          currentState = message.state;
          if ("warning" in message) {
            sessionWarning = typeof message.warning === "string" ? message.warning : "";
          } else if (message.state === STATE.IDLE || message.state === STATE.ERROR) {
            sessionWarning = "";
          }
          if (message.state === STATE.IDLE) {
            activeTabId = null;
            sessionWarning = "";
            scheduleOffscreenTeardown();
          } else {
            cancelOffscreenTeardown();
          }
          await mirrorState();
          if (message.state === STATE.ERROR) {
            sessionWarning = "";
            await closeOffscreenDocumentIfPresent();
          }
          chrome.runtime.sendMessage({
            type: MSG.STATE,
            state: message.state,
            warning: sessionWarning
          }).catch(() => {});
          return { ok: true };
        });

      case MSG.OFFSCREEN_ERROR:
        return withLifecycleLock(async () => {
          cancelOffscreenTeardown();
          currentState = STATE.ERROR;
          activeTabId = null;
          sessionWarning = "";
          clearPendingFinals();
          // Mirror error/state and close offscreen BEFORE broadcasting ERROR to
          // popup so a quick user retry sees the closed document cleanly.
          const failure = {
            code: message.code || "UNKNOWN",
            message: message.message || "",
            stack: message.stack || "",
            t: Date.now()
          };
          DIAG.attachError(failure.code, failure.message, failure.stack);
          await mirrorError(failure);
          await mirrorState();
          await closeOffscreenDocumentIfPresent();
          chrome.runtime.sendMessage({
            type: MSG.STATE,
            state: STATE.ERROR,
            warning: ""
          }).catch(() => {});
          chrome.runtime.sendMessage({
            type: MSG.ERROR,
            code: message.code,
            message: message.message
          }).catch(() => {});
          return { ok: true };
        });

      case MSG.OFFSCREEN_TRANSCRIPT:
        if (!message.tabId) return { ok: false, error: "No target tab." };
        return withFlushFinalsLock(async () => {
          if (overlayBlockedTab === message.tabId && Date.now() < overlayBlockedUntil) {
            queuePendingFinal(message.tabId, message.event);
            return { ok: false, error: lastTabMessageError || "Overlay unavailable (cooldown)." };
          }
          try {
            await flushPendingFinalsUnlocked(
              message.tabId,
              async (payload) => {
                await ensureOverlayAndSend(message.tabId, payload);
                return true;
              },
              message.event?.action === MSG.TRANSCRIPT_FINAL ? message.event.lineId : null
            );
            await ensureOverlayAndSend(message.tabId, toTranscriptPayload(message.event));
            reportedOverlayAccessTab = null;
            if (overlayBlockedTab === message.tabId) {
              overlayBlockedTab = null;
              overlayBlockedUntil = 0;
            }
            if (sessionWarning && /overlay/i.test(sessionWarning)) {
              sessionWarning = "";
              chrome.runtime.sendMessage({
                type: MSG.STATE,
                state: currentState,
                warning: ""
              }).catch(() => {});
            }
          } catch (error) {
            overlayBlockedTab = message.tabId;
            overlayBlockedUntil = Date.now() + OVERLAY_RETRY_COOLDOWN_MS;
            queuePendingFinal(message.tabId, message.event);
            if (reportedOverlayAccessTab !== message.tabId) {
              reportedOverlayAccessTab = message.tabId;
              DIAG.record("sw", "warn", `overlay delivery failed for tab ${message.tabId}: ${error.message}`);
            }
            return { ok: false, error: error.message };
          }
          return { ok: true };
        });

      case MSG.OFFSCREEN_CLEAR_INTERIM:
        if (message.tabId) {
          await sendToTab(message.tabId, {
            type: MSG.CLEAR_INTERIM
          });
        }
        return { ok: true };

      default:
        return { ok: false, error: "Unknown message type." };
    }
  };

  run()
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error.message
      });
    });

  return true;
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status !== "complete") return;
  await stateReady;
  if (tabId !== activeTabId || currentState === STATE.IDLE || currentState === STATE.ERROR) {
    return;
  }
  overlayBlockedTab = null;
  overlayBlockedUntil = 0;

  injectContentScript(tabId)
    .then(async () => {
      if (tabId !== activeTabId || currentState === STATE.IDLE || currentState === STATE.ERROR) {
        return;
      }
      if (lastOverlayConfig) {
        await sendToTab(tabId, {
          type: MSG.APPLY_SETTINGS,
          config: lastOverlayConfig
        });
      }
      await withFlushFinalsLock(async () => {
        if (tabId !== activeTabId || currentState === STATE.IDLE || currentState === STATE.ERROR) {
          return;
        }
        const flushed = await flushPendingFinalsUnlocked(tabId, async (payload) => {
          if (tabId !== activeTabId || currentState === STATE.IDLE || currentState === STATE.ERROR) {
            return false;
          }
          return sendToTab(tabId, payload);
        });
        if (!flushed && tabId === activeTabId && currentState !== STATE.IDLE && currentState !== STATE.ERROR) {
          overlayBlockedTab = tabId;
          overlayBlockedUntil = Date.now() + OVERLAY_RETRY_COOLDOWN_MS;
        } else if (flushed && sessionWarning && /overlay/i.test(sessionWarning)) {
          sessionWarning = "";
          chrome.runtime.sendMessage({
            type: MSG.STATE,
            state: currentState,
            warning: ""
          }).catch(() => {});
        }
      });
    })
    .catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await stateReady;
  if (tabId === activeTabId) {
    activeTabId = null;
    sessionWarning = "";
    overlayBlockedTab = null;
    overlayBlockedUntil = 0;
    clearPendingFinals();
    await mirrorState();
    if (currentState !== STATE.IDLE && currentState !== STATE.ERROR) {
      await stopSession().catch(() => {});
    }
  }
});
