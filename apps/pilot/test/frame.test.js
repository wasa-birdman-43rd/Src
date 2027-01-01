const test = require('node:test');
const assert = require('node:assert/strict');
const Frame = require('../web/frame.js');

const near = (a, b, e) => assert.ok(Math.abs(a - b) <= e, `${a} と ${b}`);

test('飛行のデータが、20バイトで往復する', () => {
  const b = Frame.encodeFlight({ seq: 300, t: 4000000000, pitot: 7.23, wind: -0.4, alt: 3.456, rpm: 92.3, heading: -10, recording: true, can: true, marks: 3, battery: 7.9 });
  assert.equal(b.byteLength, 20);
  const d = Frame.decode(b);
  assert.equal(d.seq, 300 & 255);
  assert.equal(d.t, 4000000000);
  near(d.pitot, 7.23, 0.005);
  near(d.wind, -0.4, 0.005);
  near(d.alt, 3.456, 0.005);
  near(d.rpm, 92.3, 0.05);
  near(d.heading, 350, 0.005);
  near(d.battery, 7.9, 0.03);
  assert.deepEqual([d.recording, d.recError, d.can, d.marks], [true, false, true, 3]);
});

test('ない値は、0でなくnullになる', () => {
  const d = Frame.decode(Frame.encodeFlight({ seq: 0, t: 0, pitot: null, alt: NaN }));
  assert.deepEqual([d.pitot, d.wind, d.alt, d.rpm, d.heading, d.battery], [null, null, null, null, null, null]);
});

test('位置は1 cmより細かく往復する', () => {
  const b = Frame.encodePosition({ seq: 9, fix: 4, age: 0.08, lat: 35.2945678, lon: 136.2534567, gs: 6.91, track: 359.999, acc: 0.6, sats: 24 });
  assert.equal(b.byteLength, 20);
  const d = Frame.decode(b);
  near(d.lat, 35.2945678, 1e-7);
  near(d.lon, 136.2534567, 1e-7);
  near(d.gs, 6.91, 0.005);
  assert.ok(d.track < 360);
  near(d.age, 0.08, 0.005);
});

test('測位なしでは、位置を出さない', () => {
  const d = Frame.decode(Frame.encodePosition({ seq: 1, fix: 0, lat: 35, lon: 136 }));
  assert.equal(d.fix, 0);
  assert.equal(d.lat, undefined);
});

test('短いデータ、知らない種類、違う版は捨てる', () => {
  const b = Frame.encodeFlight({ seq: 0, t: 0, pitot: 7 });
  assert.equal(Frame.decode(new DataView(b.buffer, 0, 19)), null);
  b.setUint8(0, (Frame.TYPE.FLIGHT << 4) | 1);
  assert.equal(Frame.decode(b), null);
  b.setUint8(0, 7 << 4);
  assert.equal(Frame.decode(b), null);
  assert.equal(Frame.decode(null), null);
});

test('範囲を超えた値は、端の値に止まり、符号が逆にならない', () => {
  const d = Frame.decode(Frame.encodeFlight({ seq: 0, t: 0, pitot: 999, alt: -5, rpm: 99999 }));
  near(d.pitot, 327.67, 0.01);
  assert.equal(d.alt, 0);
  near(d.rpm, 6553.5, 0.01);
});
