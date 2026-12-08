/* Orchestrator (content-script world). Rules:
   - No player JS method calls from here (Xray): all go through page-bridge.js.
   - Feature-unavailable is a quiet skip, never a retry loop.
   Pure helpers live in logic.js (unit-tested). */
(() => {
  "use strict";
  const {
    YTLogic
  } = globalThis;
  const {
    DEFAULT_CONFIG,
    waitUntil,
    findOriginalTrack,
    shouldEnforceFullscreenPause,
    isWatchPage,
    applyAmbientPref,
    isAmbientPrefOff,
    normalizeCountryCode,
    prefLocation,
    applyLocationPref,
    planLocation,
    captionTrackIsAnimated,
    pickPreferredCaptionTrack,
    decideCaptions,
    LANGUAGE_CATALOG,
    primaryLanguage
  } = YTLogic;

  // ---- config (browser.storage.sync, live-reloaded) ----
  let config = {
    ...DEFAULT_CONFIG
  };
  const log = (...a) => {
    if (config.debug) console.info("[YT Prefs]", ...a);
  };

  // Ambient Mode is page-side (not in the html5 player); its checkbox exists only in fullscreen. Proven layer: hide the glow canvas (see docs/findings.md). Removed live when the Options checkbox is turned off.
  const AMBIENT_CSS = "#cinematics{display:none!important}";

  // ---- page bridge injection ----
  // The script loads asynchronously into the PAGE world; requests sent before it installs are lost (nothing listens yet). All bridge-gated features wait for BRIDGE_READY; DOM-only features (autoplay, ambient) don't need it.
  let bridgeReady = false;

  function injectBridge() {
    if (bridgeReady || document.getElementById("yt-prefs-bridge")) return;
    const s = document.createElement("script");
    s.id = "yt-prefs-bridge";
    s.src = browser.runtime.getURL("page-bridge.js");
    s.onload = () => s.remove();
    // transient resource load failure: retry
    s.onerror = () => {
      s.remove();
      setTimeout(injectBridge, 1000);
    };
    (document.head || document.documentElement).appendChild(s);
  }

  // ---- bridge client: requestId reply-map + timeout ----
  const bridge = (() => {
    const pending = new Map();
    let seq = 0;
    window.addEventListener("message", event => {
      if (event.source !== window) return;
      const data = event.data;
      if (data?.source !== "yt-prefs-bridge") return;
      if (data.type === "BRIDGE_READY") {
        bridgeReady = true;
        return;
      }
      if (data.type === "CAPTIONS_CHANGED") {
        // Published event forwarded from the page world (see page-bridge.js watchCaptions).
        // Echoes of our own writes are dropped mid-enforcement — the feedback loop that once oscillated show/hide.
        if (captionsEnforcing) return log("captions: echo suppressed (mid-enforcement)");
        requestApply("captions-changed");
        return;
      }
      const settle = pending.get(data.requestId);
      if (!settle) return;
      pending.delete(data.requestId);
      settle.resolve(data);
    });

    function call(type, payload = {}, timeoutMs = 5000) {
      return new Promise(resolve => {
        const requestId = `ytp-${Date.now()}-${seq++}`;
        const timer = setTimeout(() => {
          pending.delete(requestId);
          resolve({
            error: `Bridge timeout: ${type}`
          });
        }, timeoutMs);
        pending.set(requestId, {
          resolve: r => {
            clearTimeout(timer);
            resolve(r);
          }
        });
        window.postMessage({
          source: "yt-prefs-content",
          type,
          requestId,
          ...payload
        }, "*");
      });
    }
    return {
      call
    };
  })();

  // ---- helpers ----
  const getPlayer = () => document.querySelector("#movie_player");
  const getVideo = () => document.querySelector("video.html5-main-video");

  // Single-flight serialized apply chain (no sleeps, no polling intervals).
  let chain = Promise.resolve();

  function requestApply(reason) {
    chain = chain.then(() => applyAll(reason).catch(e => log("apply error", e)));
  }

  async function applyAll(reason) {
    // A stale intent must never survive into a new page/video: it is consumed by the next play event or dropped here, whichever comes first.
    playIntent = false;
    // Manual caption respect is scoped to one video: any real navigation (or fresh load) starts clean.
    if (reason === "init" || reason === "navigate" || reason === "popstate" || reason === "player-replaced") {
      captionVisibilityChoice = false;
      captionTrackChoice = false;
    }
    // DOM-only and player-independent: must run before the watch-page bail.
    await enforceSidebarCollapsed();
    // Non-watch pages (home, search) have no player: bail fast
    if (!getPlayer() &&
      !(await waitUntil(() => !!getPlayer(), {
        interval: 100,
        timeout: 3000
      }))) return;
    log("applyAll:", reason);
    // Subtitle events need only the subtitle mechanism — re-running autoplay/ambient/audio enforcement on every caption flip was log noise and wasted bridge calls.
    if (reason === "captions-changed") {
      if (config.preferOriginalCaptions || config.captionsPolicy) await enforceCaptions();
      return;
    }
    // DOM-only: instant, no bridge needed
    await enforceAutoplayOff();
    applyAmbientStyle();
    applyAmbientPreference();
    // Player-API features wait for the bridge instead of burning a call timeout.
    if (!(await waitUntil(() => bridgeReady, {
        interval: 100,
        timeout: 6000
      })))
      return log("bridge never became ready; API features skipped");
    if (config.selectOriginalAudio) await applyOriginalAudio();
    if (config.disableStableVolume) await applyStableVolume();
    if (config.disableAnnotations) await applyAnnotations();
    if (config.preferOriginalCaptions || config.captionsPolicy) await enforceCaptions();
  }

  // ---- autoplay: DOM attribute + click; locale-free, works today ----
  async function enforceAutoplayOff() {
    if (!config.disableAutoplay) return;
    let b = document.querySelector(".ytp-autonav-toggle-button");
    if (!b) {
      // The control renders shortly after the player on watch pages.
      await waitUntil(() => !!document.querySelector(".ytp-autonav-toggle-button"), {
        interval: 100,
        timeout: 2000
      });
      b = document.querySelector(".ytp-autonav-toggle-button");
    }
    if (!b) return log("autoplay button not found (skip)");
    if (b.getAttribute("aria-checked") === "true") {
      b.click();
      log("autoplay disabled");
    } else {
      log("autoplay already off");
    }
  }

  // ---- click-through autoplay: the NEW video itself starts playing ----
  /* The autonav toggle above only governs the NEXT video.
  Arriving by click from another watch page starts this video unconditionally — a different mechanism, blocked here:
  every play without a fresh user play-intent is paused.
  Intent = trusted pointerdown on player controls/video or the k/space keys (never while typing). */
  let playIntent = false;

  function markPlayIntent(event) {
    if (!config.disableAutoplay) return;
    const viaKey = event.type === "keydown" &&
      (event.key === "k" || event.key === " ") && !event.repeat &&
      !(event.target instanceof Element &&
        event.target.closest("input, textarea, [contenteditable]"));
    const viaControl = event.type === "pointerdown" && event.isTrusted &&
      event.target instanceof Element && !!event.target.closest(
        "video.html5-main-video, .ytp-play-button, .ytp-large-play-button, .ytp-chrome-controls");
    if (!viaKey && !viaControl) return;
    playIntent = true;
    log("play intent recorded");
  }
  document.addEventListener("keydown", markPlayIntent, true);
  document.addEventListener("pointerdown", markPlayIntent, true);

  // play does not bubble — capture phase on document still sees it.
  document.addEventListener("play", event => {
    if (!config.disableAutoplay) return;
    const v = event.target;
    if (!(v instanceof HTMLVideoElement)) return;
    if (playIntent) {
      playIntent = false;
      return log("autoplay: user-initiated play allowed");
    }
    v.pause();
    log("autoplay blocked: playback started without user intent");
  }, true);

  // ---- original audio ----
  async function applyOriginalAudio() {
    const listed = await bridge.call("GET_AUDIO_TRACKS");
    if (listed.error) return log("audio list failed:", listed.error);
    const tracks = listed.tracks ?? [];
    if (tracks.length < 2) return log("single audio track; nothing to switch");
    const original = findOriginalTrack(tracks);
    if (!original) return log("original track unavailable on this video");
    if (listed.currentId === original.id) return log("original audio already active");
    const set = await bridge.call("SET_AUDIO_TRACK", {
      trackId: original.id
    });
    if (set.error || !set.success) return log("setAudioTrack failed:", set.error);
    const ok = await waitUntil(
      () => bridge.call("GET_AUDIO_TRACKS")
      .then(r => r.currentId === original.id), {
        interval: 150,
        timeout: 5000
      });
    log("original audio verified:", ok);
    return ok;
  }

  // ---- Stable Volume: direct API (menu greying-out is UI-only, oddity #2) ----
  async function applyStableVolume() {
    const st = await bridge.call("GET_DRC");
    if (st.error) return log("drc probe failed:", st.error);
    if (st.value === 0) return log("stable volume already off");
    if (st.value !== 1) return log("stable volume not applicable here");
    const off = await bridge.call("SET_DRC", {
      enabled: false
    });
    if (off.error) return log("setDrc failed:", off.error);
    const ok = await waitUntil(
      () => bridge.call("GET_DRC").then(r => r.value === 0), {
        interval: 150,
        timeout: 3000
      });
    log("stable volume off verified:", ok);
  }

  // ---- Annotations: same call as YouTube's own checkbox ----
  async function applyAnnotations() {
    // The module registers shortly after video data arrives; give it a short window, then treat absence as the normal "video has no annotations".
    let r;
    const decided = await waitUntil(async () => {
      r = await bridge.call("SET_ANNOTATIONS", {
        enabled: false
      });
      return r.available === true || !!r.error;
    }, {
      interval: 250,
      timeout: 2000
    });
    if (!decided) return log("annotations not available on this video (skip)");
    if (r.error) return log("annotations unload failed:", r.error);
    log("annotations unloaded");
  }

  // ---- ambient: CSS layer + real PREF-cookie preference ----
  let ambientStyle = null;

  function applyAmbientStyle() {
    if (!config.disableAmbientMode) {
      ambientStyle?.remove();
      ambientStyle = null;
      return;
    }
    if (!ambientStyle || !ambientStyle.isConnected) {
      ambientStyle = document.createElement("style");
      ambientStyle.id = "yt-prefs-ambient-off";
      ambientStyle.textContent = AMBIENT_CSS;
      document.documentElement.appendChild(ambientStyle);
    }
  }

  /* YouTube's html5-player (base.js) checkbox persists the Ambient setting as bits in the PREF cookie (f7: 0x10=on, 0x40=user-changed; verified: the first manual toggle on this machine wrote 100->140).
  The NEWER Polymer settings menu variant reads/writes server-side instead (InnerTube modifySetting keyed to the logged-out CONSISTENCY cookie; local stores provably unchanged across an on/off/reload cycle — docs/findings.md).
  This write is therefore INSURANCE: it unchecks the menu on builds/contexts that use the PREF-backed checkbox, and never hurts the others. The #cinematics CSS layer above is what guarantees the glow stays off.
  Cookie semantics copied from YouTube's own code (cma.save -> g.nq -> hl): domain=youtube.com, path=/, TTL 2y, SECURE (non-secure document.cookie writes do not replace the Secure cookie — they phantom-duplicate it).
  Read mirrors hl.get: the LAST PREF occurrence wins. */
  function readPrefCookie() {
    let value = "";
    for (const part of document.cookie.split(";")) {
      const kv = part.trim();
      if (kv.startsWith("PREF=")) value = kv.slice(5);
    }
    return value;
  }

  function writePrefCookie(value) {
    // Remove any phantom PREF entries created by earlier non-secure writes.
    document.cookie = "PREF=;path=/;domain=youtube.com;max-age=0";
    document.cookie = "PREF=;path=/;max-age=0";
    document.cookie =
      `PREF=${value};path=/;domain=youtube.com;secure;max-age=63072000`;
  }

  // ---- location: gl field of the PREF cookie; the server reads it, so the page has to be reloaded ----
  // The state lives in the page's localStorage, so it is scoped like the cookie itself (private windows and containers have their own).
  const LOCATION_STATE_KEY = "yt-prefs-location";
  // Marks a load caused by our own reload, so a rejected write can never loop.
  const LOCATION_RELOAD_KEY = "yt-prefs-location-reload";

  // Returns true when the page is being reloaded.
  function applyLocation(settingChanged) {
    const setting = normalizeCountryCode(config.location);
    const reloadedFor = sessionStorage.getItem(LOCATION_RELOAD_KEY);
    sessionStorage.removeItem(LOCATION_RELOAD_KEY);
    let state = null;
    try {
      state = JSON.parse(localStorage.getItem(LOCATION_STATE_KEY));
    } catch { /* unreadable state counts as none */ }
    const current = readPrefCookie();
    const plan = planLocation(setting, prefLocation(current), state);
    if (plan.state) localStorage.setItem(LOCATION_STATE_KEY, JSON.stringify(plan.state));
    else localStorage.removeItem(LOCATION_STATE_KEY);
    if (plan.write) {
      writePrefCookie(applyLocationPref(current, setting));
      if (prefLocation(readPrefCookie()) !== setting) {
        log("location: write failed");
        return false;
      }
    }
    // A changed setting reloads every open tab, including those that find the cookie already written by another tab.
    if (!setting || !(plan.write || settingChanged)) return false;
    if (!settingChanged && reloadedFor === setting) {
      log("location: still not applied after a reload (skip)");
      return false;
    }
    sessionStorage.setItem(LOCATION_RELOAD_KEY, setting);
    location.reload();
    return true;
  }

  function applyAmbientPreference() {
    if (!config.disableAmbientMode) return;
    const current = readPrefCookie();
    if (isAmbientPrefOff(current)) return log("ambient PREF bits already off");
    const {
      value,
      changed
    } = applyAmbientPref(current, false);
    if (!changed) return;
    writePrefCookie(value);
    log("ambient PREF bits (old-menu insurance) off:",
      isAmbientPrefOff(readPrefCookie()) ? "verified" : "write failed");
  }

  // ---- respect manual caption choices (per video) ----
  /* Turning CC on lets YouTube auto-pick a track (interface-language default) — that is not a user choice, so the track picker keeps enforcing.
  A trusted click on the CC button = a visibility choice: the policy stands down for this video.
  A trusted click on any settings-menu row = an explicit pick: picker and policy both stand down until the next video.
  Current builds dropped the ytp-caption-track element, so .ytp-menuitem is the stable menu signal. */
  let captionVisibilityChoice = false,
    captionTrackChoice = false,
    captionsEnforcing = false;

  document.addEventListener("click", e => {
    if (e.isTrusted !== true || !(e.target instanceof Element)) return;
    if (e.target.closest(".ytp-subtitles-button")) {
      captionVisibilityChoice = true;
      log("captions: CC toggled by user; visibility respected this video");
    } else if (e.target.closest(".ytp-menuitem")) {
      captionVisibilityChoice = captionTrackChoice = true;
      log("captions: menu choice by user; captions untouched this video");
    }
  }, true);

  // Keyboard caption toggles are the same visibility choice as clicking CC.
  document.addEventListener("keydown", e => {
    if (e.isTrusted !== true || e.repeat) return;
    const k = String(e.key).toLowerCase();
    if (k !== "t" && k !== "c") return;
    if (e.target instanceof Element && e.target.closest("input, textarea, [contenteditable]")) return;
    captionVisibilityChoice = true;
    log("captions: keyboard toggle by user; visibility respected this video");
  }, true);

  // ---- caption enforcement: visibility policy + track selection, unified ----
  /* Rationale from live logs: writing the captions TRACK while subtitles are OFF is dropped by YouTube (it re-applies its sticky pick at video start) —
  that produced endless "selected ... verified: false" and left English as the de-facto track, surfacing the moment the user pressed t.
  Order of operations: 1) decide visibility (manual respect > policy), 2) enforce the preferred track ONLY when captions are or will be shown, with a bounded verify-retry, 3) final visibility write (a track switch forces captions ON, so visibility gets the last word).
  Track preference stays as before: original-audio language, manual > Standard > asr, Animated never wins (logic.js pickers). */
  async function enforceCaptions() {
    const st = await bridge.call("GET_CAPTIONS");
    if (st.error) return log("captions probe failed:", st.error);
    const list = st.list ?? [];
    if (list.length === 0) return log("captions: no tracks (skip)");
    const visibleNow = st.on === true;
    // What the viewer actually READS: YouTube may render a translation of the selected track (translationLanguage wins over languageCode).
    const rendered = t => t ? (t.translationLanguageCode ?? t.languageCode ?? null) : null;
    captionsEnforcing = true;
    try {
      // The policy keys on STABLE video facts, never on the ephemeral selection:
      // st.current is null exactly while subtitles are hidden, which previously fed the unlisted branch and oscillated show/hide forever via captionschanged echoes.
      // The picker target is the language the video WOULD show — computed first, reused for decision and selection.
      const target = (config.preferOriginalCaptions && !captionTrackChoice) ?
        pickPreferredCaptionTrack(list, st.audioLanguage ?? null,
          st.current?.languageCode ?? list[0]?.languageCode ?? null) :
        null;
      const policyLang = rendered(target ?? st.current ?? list[0]);

      const pol = config.captionsPolicy;
      // The music setting wins over every language rule.
      const music = config.hideMusicCaptions && st.category === "Music";
      const decision = music ? "off" : pol ?
        decideCaptions(pol, st.audioLanguage, policyLang, LANGUAGE_CATALOG) :
        "keep";
      let wantVisible = visibleNow;
      if (!captionVisibilityChoice && decision === "on") wantVisible = true;
      if (!captionVisibilityChoice && decision === "off") wantVisible = false;
      if (pol || music) log("captions policy:", decision, music ? "(music video)" : "",
        "(audio:", st.audioLanguage ?? "?", "/subs:", policyLang ?? "?", ")",
        captionVisibilityChoice ? "— user choice respected" : "");

      if (target && wantVisible) {
        const sameTrack = st.current && st.current.vssId === target.vssId &&
          !captionTrackIsAnimated(st.current);
        // A matching vssId is NOT enough: the current track may carry a translationLanguage override (live-proven) — the rendered language must match too.
        const sameRendering = sameTrack &&
          primaryLanguage(rendered(st.current)) === primaryLanguage(target.languageCode);
        if (!target.vssId) log("captions: target track has no vssId (skip)");
        else if (sameRendering)
          log("captions: preferred track already selected:", target.languageCode);
        else {
          // Re-selecting the FRESH tracklist object (which carries no translationLanguage) clears the override — the lever identified by the 2026-11-22 probe.
          const set = await bridge.call("SET_CAPTION_TRACK", {
            vssId: target.vssId
          });
          if (set.error) return log("setCaptionTrack failed:", set.error);
          const ok = await waitUntil(async () => {
            const r = await bridge.call("GET_CAPTIONS");
            return r.current && r.current.vssId === target.vssId &&
              !captionTrackIsAnimated(r.current) &&
              primaryLanguage(rendered(r.current)) === primaryLanguage(target.languageCode);
          }, {
            interval: 150,
            timeout: 1500
          });
          log("captions: selected", target.languageCode, target.trackName ?? "",
            sameTrack ? "(cleared translation override," : "(track", st.current?.vssId ?? "?", "->",
            "audio:", st.audioLanguage ?? "?", ") verified:", ok);
        }
      }

      if (!captionVisibilityChoice && wantVisible !== visibleNow) {
        const r = await bridge.call("SET_CAPTIONS_VISIBLE", {
          enabled: wantVisible
        });
        log("captions visibility:", wantVisible ? "shown" : "hidden",
          "verified:", r.visible === wantVisible);
      }
    } finally {
      captionsEnforcing = false;
    }
  }

  // ---- left sidebar (guide) collapse: all non-watch pages ----
  /* Live probe 2026-11-17 (user's build, search page, sidebar open):
  guide = tp-yt-app-drawer#guide, open state = `opened` attribute;
  two yt-icon-button#guide-button instances exist, the bound one carries
  pressed="true" while open; clicking either toggles.
  Requirement: once the user manually re-opens the guide, do not touch it
  again in this page session (until reload). Our own synthetic clicks are
  filtered via isTrusted, so only user toggles arm the respect-flag. */
  let userReopenedGuide = false;

  document.addEventListener("click", e => {
    if (e.isTrusted !== true || !(e.target instanceof Element)) return;
    if (!e.target.closest("#guide-button")) return;
    // A trusted toggle while the drawer is closed means the user opens it.
    if (!document.querySelector("#guide[opened]")) {
      userReopenedGuide = true;
      log("sidebar: reopened by user; leaving it alone this page session");
    }
  }, true);

  async function enforceSidebarCollapsed() {
    if (!config.collapseSidebar) return log("sidebar: option off (skip)");
    if (isWatchPage(location.href)) return log("sidebar: watch page, untouched (skip)");
    if (userReopenedGuide) return log("sidebar: user reopened guide; respecting it (skip)");
    const guide = document.querySelector("#guide");
    if (!guide) return log("sidebar: no #guide on this page (skip)");
    if (!guide.hasAttribute("opened")) return log("sidebar already collapsed");
    const btn = document.querySelector("#guide-button[pressed='true']") ||
      document.querySelector("#guide-button");
    if (!btn) return log("sidebar: toggle button not found (skip)");
    btn.click();
    const ok = await waitUntil(() => !document.querySelector("#guide[opened]"), {
      interval: 100,
      timeout: 2000
    });
    log("sidebar collapse verified:", ok);
  }

  // ---- fullscreen autoplay guard (BOTH directions, ANY exit method) ----
  /* Intent tracking (button click / f key) is best-effort only: exits via Esc or browser chrome never fire it.
  The authoritative signal is the video's paused state sampled in the CAPTURE phase of fullscreenchange — the page player resumes only after that event — plus a bounded play-listener that re-pauses a resume arriving within the guard window. */
  const RESUME_GUARD_MS = 1200;
  let pausedBeforeToggle = null;
  let resumeGuardTimer = null;

  function noteIntent(event) {
    if (!config.preventFullscreenAutoplay) return;
    const viaButton = event.target instanceof Element &&
      !!event.target.closest(".ytp-fullscreen-button");
    const viaKey = event.type === "keydown" &&
      event.key.toLowerCase() === "f" && !event.repeat &&
      !event.ctrlKey && !event.metaKey && !event.altKey &&
      // pressing f while typing in the search box must not arm the guard
      !(event.target instanceof Element &&
        event.target.closest("input, textarea, [contenteditable]"));
    if (!viaButton && !viaKey) return;
    const v = getVideo();
    if (v) pausedBeforeToggle = v.paused;
  }
  document.addEventListener("click", noteIntent, true);
  document.addEventListener("keydown", noteIntent, true);

  function disarmResumeGuard(video) {
    if (!resumeGuardTimer) return;
    clearTimeout(resumeGuardTimer.stop);
    video?.removeEventListener("play", resumeGuardTimer.onPlay);
    resumeGuardTimer = null;
  }

  function armResumeGuard(video) {
    disarmResumeGuard(video);
    const onPlay = () => {
      if (!video.paused) {
        video.pause();
        log("fullscreen autoplay prevented");
      }
    };
    video.addEventListener("play", onPlay);
    const stop = setTimeout(() => {
      video.removeEventListener("play", onPlay);
      resumeGuardTimer = null;
    }, RESUME_GUARD_MS);
    resumeGuardTimer = {
      onPlay,
      stop
    };
  }

  document.addEventListener("fullscreenchange", () => {
    if (config.preventFullscreenAutoplay) {
      const v = getVideo();
      // Fall back to the transition-time state when intent tracking missed
      // the trigger (Esc exit, browser fullscreen button, programmatic).
      const wasPaused = pausedBeforeToggle ?? (v ? v.paused : null);
      pausedBeforeToggle = null;
      if (wasPaused === true && v) {
        if (shouldEnforceFullscreenPause(true, !v.paused)) {
          v.pause();
          log("fullscreen autoplay prevented");
        } else {
          armResumeGuard(v);
        }
      } else {
        // user wanted playback (or state unknown): no guard
        disarmResumeGuard(v);
      }
    }
    requestApply("fullscreen-change");
  }, true);

  // ---- triggers: navigation + actual player replacement only ----
  document.addEventListener("yt-navigate-finish", () => requestApply("navigate"));
  window.addEventListener("popstate", () => requestApply("popstate"));
  // Published player events (captionschanged) travel through the player's own page-world dispatcher, not the DOM — a proven-live test saw nothing on document listeners.
  // page-bridge.js subscribes on the player element and forwards CAPTIONS_CHANGED messages; handled in the bridge client above.
  let lastPlayerRef = null;
  new MutationObserver(() => {
    const p = getPlayer();
    if (p && p !== lastPlayerRef) {
      lastPlayerRef = p;
      requestApply("player-replaced");
    }
  }).observe(document.documentElement, {
    childList: true,
    subtree: true
  });

  // ---- init ----
  async function init() {
    injectBridge();
    const stored = await browser.storage.sync.get(DEFAULT_CONFIG);
    config = {
      ...DEFAULT_CONFIG,
      ...stored
    };
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      for (const [k, v] of Object.entries(changes))
        if (k in DEFAULT_CONFIG) config[k] = v.newValue ?? DEFAULT_CONFIG[k];
      const moved = changes.location && changes.location.oldValue !== changes.location.newValue;
      if (moved && applyLocation(true)) return;
      requestApply("config-change");
    });
    if (applyLocation(false)) return;
    requestApply("init");
  }
  init();
})();
