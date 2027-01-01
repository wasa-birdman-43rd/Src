// 地図の名前と印の置き場所。重ねないこと、動く地図で跳んだり点滅したりしないこと。
const test = require('node:test');
const assert = require('node:assert/strict');
const Place = require('../web/place.js');

test('名前：先に置いたものを避け、空いている所のうち、先に書いた側へ置く', () => {
  const area = [0, 0, 100, 100];
  const steps = [[0, -10], [0, 10]];
  const put = (taken) => Place.freest([50, 50], [10, 4], steps, taken, area);
  assert.deepEqual(put([]), { at: [50, 40], cost: 0 });
  assert.deepEqual(put([[40, 30, 60, 45]]), { at: [50, 60], cost: 0 });
  // どちらも塞がっているときは、重なりの小さいほう
  const both = put([[40, 30, 60, 45], [40, 62, 60, 80]]);
  assert.deepEqual(both.at, [50, 60]);
  assert.equal(both.cost, 20 * 2);
  // 上下が範囲の外になる所は使わず、左右は内へ寄せる
  assert.deepEqual(Place.freest([3, 8], [10, 4], steps, [], area).at, [10, 18]);
});

// 候補は3段×2つの側。openに入っている組だけが空いている
const spots = (open) => (row, side) => (open.includes(`${row}${side}`) ? { x: row * 10, y: side * 30 } : null);

test('島の方向：置いた所が空いている間は動かさない。よりよい所へは、1秒空いていたときだけ移す', () => {
  const k = new Place.Keeper(3, 2);
  const at = (ms, open) => {
    const p = k.choose('島', 'a', spots(open), 12, ms);
    return p && `${p.row}${p.side}`;
  };
  assert.equal(at(0, ['20']), '20');
  assert.equal(at(100, ['00', '20']), '20');
  assert.equal(at(600, ['20']), '20', '途中で塞がったら、数え直す');
  assert.equal(at(700, ['00', '20']), '20');
  assert.equal(at(1600, ['00', '20']), '20');
  assert.equal(at(1750, ['00', '20']), '00');
});

test('島の方向：使えなくなったら、すぐ近くへ移すか、消す。消したものは、1秒空くまで出さない', () => {
  const k = new Place.Keeper(3, 2);
  const at = (ms, open) => {
    const p = k.choose('島', 'a', spots(open), 12, ms);
    return p && `${p.row}${p.side}`;
  };
  assert.equal(at(0, ['00']), '00');
  assert.equal(at(100, ['10']), '10', '近く');
  assert.equal(at(200, ['01']), null, '離れた側へは跳ばない');
  assert.equal(k.shown('島'), false);
  assert.equal(at(300, ['01']), null);
  assert.equal(at(1100, ['01']), null);
  assert.equal(at(1350, ['01']), '01');
  assert.equal(k.shown('島'), true);
});

test('島の方向：地図の範囲が変わったときと、1秒描かなかったときは、初めから決め直す', () => {
  const k = new Place.Keeper(3, 2);
  const put = (key, ms, open) => k.choose('島', key, spots(open), 12, ms)?.row;
  assert.equal(put('a', 0, ['20']), 2);
  assert.equal(put('b', 100, ['00', '20']), 0);
  assert.equal(put('b', 200, ['20']), undefined);
  assert.equal(put('b', 1300, ['20']), 2);
});
