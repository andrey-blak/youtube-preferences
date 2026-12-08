import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const code = await readFile(new URL("../src/logic.js", import.meta.url), "utf8");
// vm contexts get built-ins but no host timers/console/URL; provide them here.
// In the browser these are real globals, so logic.js stays environment-agnostic.
const sandbox = vm.createContext({
  console, setInterval, clearInterval, setTimeout, clearTimeout, URL
});
vm.runInContext(code, sandbox);
const { YTLogic } = sandbox;

// The bridge flattens live tracks via getLanguageInfo(); logic works on the
// flat shape, so the test helper produces it directly.
const track = ({ id, name, isOriginal, isDefault }) =>
  ({ id, name, isOriginal, isDefault });

test("DEFAULT_CONFIG exists", () => {
  assert.equal(typeof YTLogic.DEFAULT_CONFIG, "object");
  for (const k of ["disableAutoplay", "selectOriginalAudio", "disableStableVolume",
    "disableAnnotations", "disableAmbientMode", "preventFullscreenAutoplay",
    "collapseSidebar", "preferOriginalCaptions"])
    assert.equal(YTLogic.DEFAULT_CONFIG[k], true);
  assert.equal(YTLogic.DEFAULT_CONFIG.debug, false);   // logging off by default
});

test("findOriginalTrack: isOriginal flag wins", () => {
  const o = track({ id: "x", name: "Spanish", isOriginal: true });
  assert.equal(YTLogic.findOriginalTrack([track({ id: "a", name: "English" }), o]), o);
});

test("findOriginalTrack: id marker fallback", () => {
  const o = track({ id: "EghvcmlnaW5hb190cmFjaw", name: "Original" });
  assert.equal(YTLogic.findOriginalTrack([o]), o);
});

test("findOriginalTrack: localized-name fallback", () => {
  const o = track({ id: "zz", name: "Оригінальна" });   // uk
  assert.equal(YTLogic.findOriginalTrack([o]), o);
});

test("findOriginalTrack: none → null (never guess another track)", () => {
  assert.equal(YTLogic.findOriginalTrack([track({ id: "d", name: "Deutsch" })]), null);
  assert.equal(YTLogic.findOriginalTrack([]), null);
  assert.equal(YTLogic.findOriginalTrack(undefined), null);
});

test("shouldEnforceFullscreenPause", () => {
  assert.equal(YTLogic.shouldEnforceFullscreenPause(true, true), true);  // was paused, now playing
  assert.equal(YTLogic.shouldEnforceFullscreenPause(true, false), false);
  assert.equal(YTLogic.shouldEnforceFullscreenPause(null, true), false);
});

test("waitUntil resolves true when predicate turns truthy", async () => {
  let n = 0;
  assert.equal(await YTLogic.waitUntil(() => ++n >= 3, { interval: 10, timeout: 1000 }), true);
});

test("waitUntil resolves false on timeout", async () => {
  assert.equal(await YTLogic.waitUntil(() => false, { interval: 10, timeout: 60 }), false);
});

test("waitUntil async predicate supported", async () => {
  assert.equal(await YTLogic.waitUntil(async () => true, { interval: 10, timeout: 500 }), true);
});

// ---- sidebar collapse (feature B): pure watch-page predicate ----
test("isWatchPage: /watch and /live only", () => {
  assert.equal(YTLogic.isWatchPage("https://www.youtube.com/watch?v=x&list=y"), true);
  assert.equal(YTLogic.isWatchPage("https://www.youtube.com/live/abc123"), true);
  assert.equal(YTLogic.isWatchPage("https://www.youtube.com/results?search_query=asd"), false);
  assert.equal(YTLogic.isWatchPage("https://www.youtube.com/"), false);
  assert.equal(YTLogic.isWatchPage("https://www.youtube.com/feed/subscriptions"), false);
  assert.equal(YTLogic.isWatchPage("https://www.youtube.com/shorts/xyz"), false);
  assert.equal(YTLogic.isWatchPage("not a url"), false);
});

// ---- ambient preference (PREF cookie f7 bits) — golden vectors captured from
// the user's live YouTube 2026-11-10: checked f7=100 -> unchecked f7=140. ----
test("applyAmbientPref: matches YouTube's own off-transition bit-for-bit", () => {
  const r = YTLogic.applyAmbientPref("tz=Europe.Kyiv&f5=30000&f7=100", false);
  assert.equal(r.value, "tz=Europe.Kyiv&f5=30000&f7=140");
  assert.equal(r.changed, true);
});

test("applyAmbientPref: idempotent when already off", () => {
  const r = YTLogic.applyAmbientPref("tz=Europe.Kyiv&f5=30000&f7=140", false);
  assert.equal(r.changed, false);
  assert.equal(r.value, "tz=Europe.Kyiv&f5=30000&f7=140");
});

test("applyAmbientPref: creates f7 field when missing", () => {
  const r = YTLogic.applyAmbientPref("tz=Europe.Kyiv", false);
  assert.equal(r.value, "tz=Europe.Kyiv&f7=40");
  assert.equal(r.changed, true);
});

test("applyAmbientPref: on restores bit 190 and keeps 192 + foreign bits", () => {
  assert.equal(YTLogic.applyAmbientPref("f7=140", true).value, "f7=150");
});

test("isAmbientPrefOff", () => {
  assert.equal(YTLogic.isAmbientPrefOff("f7=140"), true);
  assert.equal(YTLogic.isAmbientPrefOff("f7=150"), false); // changed + ON
  assert.equal(YTLogic.isAmbientPrefOff("f7=100"), false); // untouched default (on)
  assert.equal(YTLogic.isAmbientPrefOff(""), false);       // no PREF yet
  assert.equal(YTLogic.isAmbientPrefOff("f7=zz!"), false); // malformed hex → don't claim
});

// ---- captions style (feature C): Animated vs Standard vs auto-generated ----
// Vectors mirror the live video pi3hXvj2A4g.
// The words "Animated"/"Standard" survive localization in trackName and in names.
// The legacy auto-generated track has kind:"asr" and vssId "a.<lang>".
test("captionTrackIsAnimated: by trackName or localized name suffix", () => {
  assert.equal(YTLogic.captionTrackIsAnimated({ trackName: "Animated" }), true);
  assert.equal(YTLogic.captionTrackIsAnimated({ name: "Английский - Animated" }), true);
  assert.equal(YTLogic.captionTrackIsAnimated({ trackName: "Standard" }), false);
  assert.equal(YTLogic.captionTrackIsAnimated({ name: "Английский (создано автоматически)" }), false);
  assert.equal(YTLogic.captionTrackIsAnimated(null), false);
});

test("pickPreferredCaptionTrack: Standard wins over auto-generated, both over nothing", () => {
  const E = t => ({ languageCode: "en", ...t });
  const tracks = [
    E({ kind: "asr", vssId: "a.en", name: "Английский (создано автоматически)" }),
    E({ vssId: ".en.x1", trackName: "Animated", name: "Английский - Animated" }),
    E({ vssId: ".en.x2", trackName: "Standard", name: "Английский - Standard" })
  ];
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, "en", null).trackName, "Standard");
  const noStd = tracks.filter(t => t.trackName !== "Standard");
  assert.equal(YTLogic.pickPreferredCaptionTrack(noStd, "en", null).kind, "asr");
  // Animated only -> null (feature skips silently)
  assert.equal(YTLogic.pickPreferredCaptionTrack(
    [E({ trackName: "Animated", vssId: ".en.x1" })], "en", null), null);
  // other language has tracks, wanted language does not -> null
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, "fr", "de"), null);
});

// ---- preferred-language caption selection (feature D):
// subtitles in the ORIGINAL AUDIO language win; within a language:
// manual (non-generated) > Standard > auto-generated; Animated is never the answer.
// Live case: Russian-audio video offering ru + en auto-generated captions —
// YouTube picks English, we must pick Russian. ----
test("pickPreferredCaptionTrack: original-audio language first", () => {
  const T = (languageCode, extra) => ({ languageCode, ...extra });
  const tracks = [
    T("en", { kind: "asr", vssId: "a.en" }),
    T("ru", { kind: "asr", vssId: "a.ru" }),
    T("ru", { trackName: "Animated", vssId: ".ru.an" }),
    T("ru", { trackName: "Standard", vssId: ".ru.st" })
  ];
  const pick = YTLogic.pickPreferredCaptionTrack(tracks, "ru", "en");
  assert.equal(pick.vssId, ".ru.st");        // ru beats en, Standard beats asr
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, null, "en").vssId, "a.en");
  // no ru tracks at all -> fallback language used
  assert.equal(YTLogic.pickPreferredCaptionTrack(
    tracks.filter(t => t.languageCode !== "ru"), "ru", "en").vssId, "a.en");
  // nothing in either language -> null
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, "fr", "de"), null);
});

test("pickPreferredCaptionTrack: manual captions beat Standard", () => {
  const tracks = [
    { languageCode: "ru", trackName: "Standard", vssId: ".ru.st" },
    { languageCode: "ru", vssId: ".ru", name: "Русские" }            // uploaded by creator
  ];
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, "ru", "en").vssId, ".ru");
});

test("pickPreferredCaptionTrack: Animated never wins even if only option", () => {
  assert.equal(YTLogic.pickPreferredCaptionTrack(
    [{ languageCode: "ru", trackName: "Animated", vssId: ".ru.an" }], "ru", null), null);
});

test("pickPreferredCaptionTrack: region subtags normalize (en audio matches en-US track)", () => {
  const tracks = [
    { languageCode: "en-US", kind: "asr", vssId: "a.en-US" },
    { languageCode: "ru", kind: "asr", vssId: "a.ru" }
  ];
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, "en", null).languageCode, "en-US");
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, "ru", null).vssId, "a.ru");
  // audio "en-US" must still match the "en-US" track
  assert.equal(YTLogic.pickPreferredCaptionTrack(tracks, "en-US", null).languageCode, "en-US");
});

test("decideCaptions: audio rule beats subtitle rule; either feeds default/unlisted", () => {
  const P = YTLogic;
  const pol = {
    default: "off",
    unlisted: "on",
    overrides: { ru: "off", en: "on", tlh: "on" }
  };
  assert.equal(P.decideCaptions(pol, "ru", "en", P.LANGUAGE_CATALOG), "off"); // Russian audio + English subs: audio rule wins
  assert.equal(P.decideCaptions(pol, "en", "en", P.LANGUAGE_CATALOG), "on");  // English audio + English subs
  assert.equal(P.decideCaptions(pol, "de", "tlh", P.LANGUAGE_CATALOG), "on"); // Klingon subtitles, no audio rule
  assert.equal(P.decideCaptions(pol, null, "tlh", P.LANGUAGE_CATALOG), "on"); // audio language unknown still works via subs
  assert.equal(P.decideCaptions(pol, "uk", "fr", P.LANGUAGE_CATALOG), "off"); // both catalogued -> default
  assert.equal(P.decideCaptions(pol, "zz", "qq", P.LANGUAGE_CATALOG), "on");  // both unknown -> unlisted
  assert.equal(P.decideCaptions(pol, "zz", "ru", P.LANGUAGE_CATALOG), "off"); // subs catalogued w/ override -> rule 2
  assert.equal(P.decideCaptions(pol, "zz", "de", P.LANGUAGE_CATALOG), "off"); // subs catalogued, no override -> default
  assert.equal(P.decideCaptions(pol, null, null, P.LANGUAGE_CATALOG), "keep"); // nothing to key on
  assert.equal(P.decideCaptions({ default: "keep", unlisted: "keep", overrides: {} }, "en", "en", P.LANGUAGE_CATALOG), "keep");
});

test("LANGUAGE_CATALOG: frozen 155-entry code list incl. Klingon", () => {
  const c = YTLogic.LANGUAGE_CATALOG;
  assert.ok(Object.prototype.hasOwnProperty.call(c, "tlh"));
  assert.ok(Object.prototype.hasOwnProperty.call(c, "ru"));
  assert.equal(Object.keys(c).length, 155);
  for (const k of Object.keys(c)) assert.equal(k, k.toLowerCase().split("-")[0]);
});

test("DEFAULT_CONFIG has captionsPolicy shaped keep/keep/{}", () => {
  const p = YTLogic.DEFAULT_CONFIG.captionsPolicy;
  assert.equal(p.default, "keep");
  assert.equal(p.unlisted, "keep");
  // YTLogic objects live in a vm realm — prototype-sensitive deepEqual would lie here
  assert.equal(Object.keys(p.overrides).length, 0);
});

// ---- options page structure guards (UI analog of "no setting may hide itself") ----
test("options.js shows every boolean setting exactly once, grouped and labeled", async () => {
  const src = await readFile(new URL("../src/options.js", import.meta.url), "utf8");
  const groupsBlock = src.match(/const GROUPS = \[[\s\S]*?\];/);
  assert.ok(groupsBlock, "const GROUPS = [...] not found in options.js");
  const labelsBlock = src.match(/const LABELS = \{[\s\S]*?\};/);
  assert.ok(labelsBlock, "const LABELS = {...} not found in options.js");
  const allKeys = Object.keys(YTLogic.DEFAULT_CONFIG);
  const boolKeys = allKeys.filter(k => typeof YTLogic.DEFAULT_CONFIG[k] === "boolean");
  const referenced = [];
  for (const m of groupsBlock[0].matchAll(/keys:\s*\[([^\]]*)\]/g))
    referenced.push(...(m[1].match(/"([^"]+)"/g) || []).map(s => s.slice(1, -1)));
  for (const key of boolKeys) {
    assert.equal(referenced.filter(k => k === key).length, 1,
      `${key} must appear exactly once in GROUPS`);
    assert.match(labelsBlock[0], new RegExp("(^|[,{\\s])" + key + ":"),
      `${key} missing from LABELS`);
  }
  for (const r of referenced)
    assert.ok(allKeys.includes(r), `GROUPS references unknown setting "${r}"`);
});

// Regression guard: content.js runs in the content-script world where the only
// global logic.js contributes is YTLogic. A `const {X} = globalThis` for
// anything else silently yields undefined and disables a feature with no error
// (this exact bug killed stable-volume/ambient/fullscreen in v1.2.0).
test("content.js only destructures globals that actually exist", async () => {
  const src = await readFile(new URL("../src/content.js", import.meta.url), "utf8");
  const exposed = new Set(["YTLogic"]); // set by logic.js; browser.* is an extension API
  const stmts = src.match(/const \{[^}]*\} = globalThis;/g) ?? [];
  assert.ok(stmts.length > 0, "expected at least one globalThis destructure");
  for (const stmt of stmts) {
    const names = stmt.slice(stmt.indexOf("{") + 1, stmt.indexOf("}"))
      .split(",").map(s => s.trim()).filter(Boolean);
    for (const n of names)
      assert.ok(exposed.has(n), `globalThis.${n} is never exposed — must come from YTLogic`);
  }
});

// ---- location (PREF cookie gl) — golden vector captured from live YouTube 2026-12-08 ----
test("location PREF field: read and replace, other fields kept", () => {
  const pref = "tz=Europe.Kyiv&f5=30000&f7=140&gl=DO";
  assert.equal(YTLogic.prefLocation(pref), "DO");
  assert.equal(YTLogic.prefLocation("tz=Europe.Kyiv&f7=40"), "");
  assert.equal(YTLogic.applyLocationPref(pref, "JP"), "tz=Europe.Kyiv&f5=30000&f7=140&gl=JP");
  assert.equal(YTLogic.applyLocationPref("", "JP"), "gl=JP");
});

test("normalizeCountryCode and COUNTRIES", () => {
  assert.equal(YTLogic.normalizeCountryCode(" jp "), "JP");
  assert.equal(YTLogic.normalizeCountryCode("JPN"), "");
  assert.equal(YTLogic.normalizeCountryCode("j1"), "");
  const codes = YTLogic.COUNTRIES.map(([c]) => c);
  assert.equal(new Set(codes).size, codes.length);
  for (const c of codes) assert.equal(YTLogic.normalizeCountryCode(c), c);
});

test("planLocation: apply, keep a menu pick for one load, then restore", () => {
  const plan = (...a) => YTLogic.planLocation(...a);
  assert.equal(plan("", "DE", null).write, false);
  const first = plan("JP", "", null);
  assert.equal(first.write, true);
  assert.equal(plan("JP", "JP", first.state).write, false);
  const picked = plan("JP", "DE", first.state);      // user picked DE in YouTube's menu
  assert.equal(picked.write, false);
  assert.equal(plan("JP", "DE", picked.state).write, true); // following load
  assert.equal(plan("FR", "JP", first.state).write, true);  // setting changed
  assert.equal(plan("JP", "", first.state).write, true);    // cookie lost, not a pick
});

test("languageCodeFromInput: 2-3 letter codes, region dropped", () => {
  assert.equal(YTLogic.languageCodeFromInput(" GSW "), "gsw");
  assert.equal(YTLogic.languageCodeFromInput("pt-BR"), "pt");
  assert.equal(YTLogic.languageCodeFromInput("zh-Hant-TW"), "zh");
  for (const v of ["", "a", "german", "p1", "pt-"])
    assert.equal(YTLogic.languageCodeFromInput(v), "");
});
