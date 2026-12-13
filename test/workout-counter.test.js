"use strict";

const fs = require("fs");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

function loadScript(id) {
  const match = html.match(new RegExp('<script id="' + id + '">([\\s\\S]*?)<\\/script>'));
  assert.ok(match, "missing script " + id);
  const module = { exports: {} };
  const run = new Function("module", "globalThis", match[1]);
  run(module, globalThis);
  return module.exports;
}

const WC = loadScript("workout-counter");
const FTMS = loadScript("ftms-parser");

function feed(w, now, fields, paused) {
  return WC.accumulate(w, {
    now: now,
    distance: fields.distance == null ? null : fields.distance,
    strokes: fields.strokes == null ? null : fields.strokes,
    rowerKcal: fields.rowerKcal == null ? null : fields.rowerKcal,
  }, !!paused);
}

function startSession(prev, sample) {
  const w = {
    baseDistance: WC.baselineAtStart(prev && prev.distance, sample.distance),
    baseStrokes: WC.baselineAtStart(prev && prev.strokes, sample.strokes),
    baseRowerKcal: WC.baselineAtStart(prev && prev.kcal, sample.rowerKcal),
    distanceM: 0,
    strokes: 0,
    rowerKcal: 0,
  };
  feed(w, sample.now, sample, false);
  return w;
}

function climb(w, key, from, to, step, t, dt) {
  let v = from;
  while (v < to) {
    t += dt;
    const fields = {};
    fields[key] = v;
    feed(w, t, fields, false);
    v += step;
  }
  t += dt;
  const last = {};
  last[key] = to;
  feed(w, t, last, false);
  return t;
}

// The pre-fix rule. A backward reading kept max(old, counter - base), so the
// shorter piece after a reset replaced nothing and the longer piece erased
// the shorter one. Distance 3000 then a reset that ended at 1830 saved 3000.
function legacyHighWater(base, samples) {
  let distanceM = 0;
  let baseDistance = base;
  for (const sample of samples) {
    if (sample + 1 < baseDistance) baseDistance = sample;
    const next = Math.max(0, sample - baseDistance);
    distanceM = Math.max(distanceM, next);
  }
  return distanceM;
}

function metersFromZeroThenReset(firstEnd, secondEnd) {
  const values = [];
  for (let v = 0; v <= firstEnd; v += 10) values.push(v);
  values.push(0, 10);
  for (let v = 20; v <= secondEnd; v += 10) values.push(v);
  return values;
}

test("Dec 13 shape: 3000 m then a counter reset then 1830 m totals 4830", () => {
  const samples = metersFromZeroThenReset(3000, 1830);
  assert.equal(legacyHighWater(0, samples), 3000);

  const w = startSession({ distance: 0, strokes: 0, kcal: 0 }, {
    now: 1000, distance: 0, strokes: 0, rowerKcal: 0,
  });
  let t = 1000;
  for (const meters of samples) {
    t += 1000;
    feed(w, t, { distance: meters }, false);
  }
  assert.equal(w.distanceM, 4830);
});

test("lifetime baseline reset still banks the piece rowed before the jump", () => {
  const samples = [];
  for (let v = 10000; v <= 13000; v += 10) samples.push(v);
  samples.push(0, 10);
  for (let v = 20; v <= 1830; v += 10) samples.push(v);
  assert.equal(legacyHighWater(10000, samples), 3000);

  const w = startSession({ distance: 10000, strokes: 0, kcal: 0 }, {
    now: 1000, distance: 10000, strokes: 0, rowerKcal: 0,
  });
  let t = 1000;
  for (const meters of samples) {
    t += 1000;
    feed(w, t, { distance: meters }, false);
  }
  assert.equal(w.distanceM, 4830);
});

test("strokes and rower kcal bank across a reset the same way distance does", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  let t = 1000;
  t = climb(w, "distance", 0, 3000, 10, t, 1000);
  t = climb(w, "strokes", 0, 600, 5, t, 1000);
  t = climb(w, "rowerKcal", 0, 100, 2, t, 1000);

  t += 1000;
  feed(w, t, { distance: 0, strokes: 0, rowerKcal: 0 }, false);
  t += 1000;
  feed(w, t, { distance: 10, strokes: 3, rowerKcal: 2 }, false);
  t = climb(w, "distance", 20, 1830, 10, t, 1000);
  t = climb(w, "strokes", 8, 366, 5, t, 1000);
  t = climb(w, "rowerKcal", 4, 38, 2, t, 1000);

  assert.equal(w.distanceM, 4830);
  assert.equal(w.strokes, 966);
  assert.equal(w.rowerKcal, 138);
});

test("a distance reset does not disturb stroke and kcal counters that kept climbing", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  let t = climb(w, "strokes", 0, 966, 6, 1000, 1000);
  t = climb(w, "rowerKcal", 0, 138, 2, t, 1000);
  t = climb(w, "distance", 0, 3000, 10, t, 1000);
  t += 1000;
  feed(w, t, { distance: 0 }, false);
  t += 1000;
  feed(w, t, { distance: 10 }, false);
  climb(w, "distance", 20, 1830, 10, t, 1000);
  assert.equal(w.distanceM, 4830);
  assert.equal(w.strokes, 966);
  assert.equal(w.rowerKcal, 138);
});

test("a one-sample backward glitch does not double-count", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 16000, { distance: 200 }, false);
  feed(w, 17000, { distance: 0 }, false);
  feed(w, 18000, { distance: 210 }, false);
  assert.equal(w.distanceM, 210);
});

test("two low glitch samples are undone when the old counter returns", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 16000, { distance: 200 }, false);
  feed(w, 17000, { distance: 0 }, false);
  feed(w, 18000, { distance: 5 }, false);
  feed(w, 19000, { distance: 210 }, false);
  assert.equal(w.distanceM, 210);
});

test("a short counter can still reset without looking like jitter", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 2000, { distance: 20 }, false);
  feed(w, 3000, { distance: 0 }, false);
  feed(w, 4000, { distance: 4 }, false);
  assert.equal(w.distanceM, 24);
  feed(w, 5000, { distance: 40 }, false);
  assert.equal(w.distanceM, 60);
});

test("a real reset that keeps climbing is not undone", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  let t = climb(w, "distance", 0, 200, 10, 1000, 1000);
  t += 1000;
  feed(w, t, { distance: 0 }, false);
  t += 1000;
  feed(w, t, { distance: 5 }, false);
  climb(w, "distance", 15, 80, 10, t, 1000);
  assert.equal(w.distanceM, 280);
});

test("reconnect zeros then the continued counter keep the gap that was rowed", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 140000, { distance: 2000 }, false);
  feed(w, 141000, { distance: 0 }, false);
  feed(w, 142000, { distance: 0 }, false);
  feed(w, 148000, { distance: 2060 }, false);
  assert.equal(w.distanceM, 2060);
});

test("a disconnected gap on a continued counter still counts", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 70000, { distance: 1000 }, false);
  const increased = feed(w, 190000, { distance: 1600 }, false);
  assert.equal(increased, true);
  assert.equal(w.distanceM, 1600);
});

test("one implausible forward spike does not inflate distance", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 36000, { distance: 500 }, false);
  const spiked = feed(w, 37000, { distance: 100000 }, false);
  assert.equal(spiked, false);
  assert.equal(w.distanceM, 500);
  feed(w, 38000, { distance: 530 }, false);
  assert.equal(w.distanceM, 530);
});

test("a forward spike that stays put is dropped and later meters still count", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 36000, { distance: 500 }, false);
  feed(w, 37000, { distance: 100000 }, false);
  feed(w, 38000, { distance: 100010 }, false);
  assert.equal(w.distanceM, 500);
  feed(w, 39000, { distance: 100025 }, false);
  assert.equal(w.distanceM, 515);
});

test("a 1 m wobble is not a reset", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 70000, { distance: 1000 }, false);
  feed(w, 71000, { distance: 999 }, false);
  feed(w, 72000, { distance: 1004 }, false);
  assert.equal(w.distanceM, 1004);
});

test("negative and empty readings are ignored", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 10000, { distance: 100, strokes: 10, rowerKcal: 4 }, false);
  feed(w, 11000, { distance: -5, strokes: -1, rowerKcal: -3 }, false);
  feed(w, 12000, {}, false);
  feed(w, 13000, { distance: 110, strokes: 12, rowerKcal: 5 }, false);
  assert.equal(w.distanceM, 110);
  assert.equal(w.strokes, 12);
  assert.equal(w.rowerKcal, 5);
});

test("fractional demo meters add up", () => {
  const w = startSession(null, { now: 0, distance: 0, strokes: 0, rowerKcal: 0 });
  let meters = 0;
  for (let i = 1; i <= 100; i++) {
    meters += 0.4;
    feed(w, i * 100, { distance: meters }, false);
  }
  assert.ok(Math.abs(w.distanceM - 40) < 1e-6);
});

test("a new session does not carry the previous machine total or the previous session", () => {
  const first = startSession(null, {
    now: 1000, distance: 50000, strokes: 4000, rowerKcal: 800,
  });
  assert.equal(first.distanceM, 0);
  assert.equal(first.strokes, 0);
  assert.equal(first.rowerKcal, 0);
  feed(first, 2000, { distance: 50012, strokes: 4004, rowerKcal: 802 }, false);
  assert.equal(first.distanceM, 12);
  assert.equal(first.strokes, 4);
  assert.equal(first.rowerKcal, 2);

  const second = startSession(
    { distance: 50012, strokes: 4004, kcal: 802 },
    { now: 3000, distance: 50012, strokes: 4004, rowerKcal: 802 }
  );
  assert.equal(second.distanceM, 0);
  assert.equal(second.strokes, 0);
  assert.equal(second.rowerKcal, 0);
  feed(second, 4000, { distance: 50020, strokes: 4006, rowerKcal: 803 }, false);
  assert.equal(second.distanceM, 8);
  assert.equal(second.strokes, 2);
  assert.equal(second.rowerKcal, 1);
});

test("the tick that starts a session still counts when a previous reading exists", () => {
  const w = startSession(
    { distance: 1000, strokes: 50, kcal: 10 },
    { now: 1000, distance: 1008, strokes: 52, rowerKcal: 11 }
  );
  assert.equal(w.distanceM, 8);
  assert.equal(w.strokes, 2);
  assert.equal(w.rowerKcal, 1);
});

test("pause excludes machine movement and resume does not count it again", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 80000, { distance: 1000, strokes: 200, rowerKcal: 40 }, false);
  feed(w, 81000, { distance: 1020, strokes: 204, rowerKcal: 41 }, true);
  feed(w, 82000, { distance: 1040, strokes: 208, rowerKcal: 42 }, true);
  feed(w, 83000, { distance: 1060, strokes: 212, rowerKcal: 43 }, true);
  assert.equal(w.distanceM, 1000);
  assert.equal(w.strokes, 200);
  assert.equal(w.rowerKcal, 40);
  feed(w, 84000, { distance: 1080, strokes: 216, rowerKcal: 44 }, false);
  assert.equal(w.distanceM, 1020);
  assert.equal(w.strokes, 204);
  assert.equal(w.rowerKcal, 41);
});

test("a reset during pause keeps the banked total and does not count the paused piece", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 70000, { distance: 1000 }, false);
  feed(w, 71000, { distance: 0 }, true);
  feed(w, 72000, { distance: 10 }, true);
  feed(w, 73000, { distance: 30 }, true);
  assert.equal(w.distanceM, 1000);
  feed(w, 74000, { distance: 50 }, false);
  assert.equal(w.distanceM, 1020);
});

test("pause zeros followed by the old counter do not double-count on resume", () => {
  const w = startSession(null, { now: 1000, distance: 0, strokes: 0, rowerKcal: 0 });
  feed(w, 140000, { distance: 2000 }, false);
  feed(w, 141000, { distance: 0 }, true);
  feed(w, 142000, { distance: 0 }, true);
  feed(w, 148000, { distance: 2060 }, true);
  assert.equal(w.distanceM, 2000);
  feed(w, 149000, { distance: 2080 }, false);
  assert.equal(w.distanceM, 2020);
});

test("stroke-count wrap still adds the strokes after the wrap", () => {
  const w = startSession({ strokes: 65500 }, {
    now: 1000, distance: 0, strokes: 65500, rowerKcal: 0,
  });
  feed(w, 9000, { strokes: 65520 }, false);
  feed(w, 17000, { strokes: 65535 }, false);
  feed(w, 18000, { strokes: 0 }, false);
  feed(w, 19000, { strokes: 3 }, false);
  assert.equal(w.strokes, 38);
});

test("FTMS total distance is a little-endian uint24, not a uint16", () => {
  function packet(distance, strokes) {
    const bytes = new Uint8Array(8);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0x0004, true);
    view.setUint8(2, 40);
    view.setUint16(3, strokes, true);
    view.setUint8(5, distance & 0xff);
    view.setUint8(6, (distance >> 8) & 0xff);
    view.setUint8(7, (distance >> 16) & 0xff);
    return bytes;
  }

  const threeK = FTMS.parseRowerData(packet(3000, 966));
  assert.equal(threeK.totalDistance, 3000);
  assert.equal(threeK.strokeCount, 966);
  assert.equal(threeK.strokeRate, 20);

  const pastUint16 = FTMS.parseRowerData(packet(70000, 10));
  assert.equal(pastUint16.totalDistance, 70000);
  assert.notEqual(pastUint16.totalDistance, 70000 & 0xffff);

  const full = FTMS.parseRowerData(packet(0xffffff, 1));
  assert.equal(full.totalDistance, 16777215);
});
