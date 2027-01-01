// 試験で共通に使う道具。
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const Frame = require('../web/frame.js');

// 差がtol以内か
const near = (a, b, tol, name = '') => assert.ok(Math.abs(a - b) <= tol, `${name} ${a} と ${b}`);

const biwa = new Core.Site(Venues.biwa, Lake);
const fuji = new Core.Site(Venues.fujikawa);

// 送る形にしてから読み戻したデータ
const flight = (d) => Frame.decode(Frame.encodeFlight(d));
const position = (d) => Frame.decode(Frame.encodePosition(d));
const motion = (d) => Frame.decode(Frame.encodeMotion(d));
const control = (d) => Frame.decode(Frame.encodeControl(d));

module.exports = { near, biwa, fuji, flight, position, motion, control };
