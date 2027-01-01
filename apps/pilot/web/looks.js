// 見せ方の案と、変えられる設定。案を選ぶと設定がまとめて変わり、その後で1つずつ変えられる。
(function (root) {
  const SETTINGS = [
    { key: 'layout', name: '配置', list: [['map', '地図重視'], ['half', '半分ずつ'], ['number', '数字重視']] },
    { key: 'range', name: '地図の範囲', list: [['near', '近く'], ['wide', '広く'], ['all', '全体']] },
    { key: 'up', name: '地図の上', list: [['track', '進む向き'], ['north', '北']], off: (s) => s.range === 'all' }, // 全体は、いつも北が上
    { key: 'trail', name: '軌跡', list: [['all', '全部'], ['300', '5分'], ['60', '1分'], ['0', 'なし']] },
    { key: 'color', name: '色', list: [['light', '明るい'], ['dark', '暗い']] },
    { key: 'alt', name: '高度', list: [['1', '出す'], ['0', '消す']] },
    { key: 'rpm', name: '回転数', list: [['1', '出す'], ['0', '消す']] },
    { key: 'wind', name: '風', list: [['1', '出す'], ['0', '消す']] },
    { key: 'lean', name: '傾きのバー', list: [['1', '出す'], ['0', '消す']] },
    { key: 'warn', name: '区域の知らせ', list: [['early', '入る前から'], ['inside', '中だけ']] },
    { key: 'voice', name: '区域の声', list: [['0', '切'], ['1', '入']] },
  ];
  const base = { layout: 'map', range: 'wide', up: 'track', trail: 'all', color: 'light', alt: '1', rpm: '1', wind: '1', lean: '1', warn: 'early', voice: '0' };
  const APART = ['warn', 'voice']; // 見た目の案に含めない設定
  const PLANS = [
    { key: '1', name: '地図', about: '地図を大きくし、進む向きを上にする', set: {} },
    { key: '2', name: '半々', about: '地図と数字を半分ずつにする', set: { layout: 'half' } },
    { key: '3', name: '数字', about: '速度と高度をできるだけ大きくし、地図は小さくする', set: { layout: 'number', rpm: '0' } },
    { key: '4', name: '全体', about: '会場の全体を、北を上にして出す。地図は動かず、自機が動く', set: { range: 'all', up: 'north' } },
  ];

  const planOf = (key) => ({ ...base, ...(PLANS.find((p) => p.key === key) || PLANS[0]).set });
  // 残しておいた設定を読む。知らない項目と値は使わない。
  const clean = (saved) => {
    const s = planOf('1');
    if (saved?.mesh) saved = { ...saved, wind: '1' }; // 風を初めは消していた版の設定。読み直して、風を出す
    for (const { key, list } of SETTINGS) if (saved && list.some(([v]) => v === saved[key])) s[key] = saved[key];
    return s;
  };
  // 実際に効いている設定。「全体」では、選んでいなくても北が上になる。
  const shown = (s) => (s.range === 'all' ? { ...s, up: 'north' } : s);
  // いまの見え方と同じ案。1つでも違えばnull。
  const planFor = (s) => (PLANS.find((p) => SETTINGS.every(({ key }) => APART.includes(key) || shown(planOf(p.key))[key] === shown(s)[key])) || { key: null }).key;

  const Looks = { SETTINGS, PLANS, planOf, clean, shown, planFor };
  if (typeof module === 'object' && module.exports) module.exports = Looks;
  else root.Looks = Looks;
})(typeof self === 'object' ? self : this);
