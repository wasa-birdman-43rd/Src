// 風の予報。追走用だけで使い、パイロットの画面には出さない。
// 気象庁のメソモデル（約5 km間隔、1時間ごと、3時間ごとに更新）を、Open-MeteoのAPIから取る。
// 予報であって、測った風ではない。取った予報は端末に残すので、圏外になっても、残りの時間ぶんは出せる。
(function (root) {
  const node = typeof module === 'object' && module.exports;
  const Core = node ? require('./core.js') : root.Core;
  const Sample = node ? require('./mesh-sample.js') : root.MeshSample; // 飛行用のアプリには入れない
  const STEP = { lat: 0.05, lon: 0.0625 }; // メソモデルの格子の間隔 [度]
  const RAD = Math.PI / 180;
  const line = ([a, b], step) => Array.from({ length: Math.round((b - a) / step) + 1 }, (_, i) => +(a + i * step).toFixed(4));
  const num = (v) => typeof v === 'number' && Number.isFinite(v);

  // 格子の風。u[時刻][点] が東向き、v[時刻][点] が北向きの成分 [m/s]。点は南西の角から、東へ、次に北へ並べる。
  class Mesh {
    constructor({ lat, lon, start, u, v }) {
      Object.assign(this, { lat: line(lat, STEP.lat), lon: line(lon, STEP.lon), start, u, v });
    }

    // 時刻time [s] をはさむ2つの時刻と、その間の割合。範囲の外ならnull
    when(time) {
      const h = (time - this.start) / 3600;
      if (!(h >= 0 && h <= this.u.length - 1)) return null;
      const i = Math.min(Math.floor(h), this.u.length - 2);
      return i < 0 ? null : [i, h - i];
    }

    value(i, f, k) {
      const mix = (w) => w[i][k] * (1 - f) + w[i + 1][k] * f;
      const ok = [this.u, this.v].every((w) => num(w[i][k]) && num(w[i + 1][k]));
      return ok ? [mix(this.u), mix(this.v)] : null;
    }

    static wind(p) {
      return { speed: Math.hypot(...p), to: Core.bearing([0, 0], p) };
    }

    grid(time) {
      const t = this.when(time);
      if (!t) return [];
      const out = [];
      this.lat.forEach((lat, y) =>
        this.lon.forEach((lon, x) => {
          const p = this.value(...t, y * this.lon.length + x);
          if (p) out.push({ lat, lon, ...Mesh.wind(p) });
        }),
      );
      return out;
    }

    // 1か所の風。まわりの4点から、距離に応じて混ぜる
    at(time, { lat, lon }) {
      const t = this.when(time);
      const y = (lat - this.lat[0]) / STEP.lat;
      const x = (lon - this.lon[0]) / STEP.lon;
      const ny = this.lat.length;
      const nx = this.lon.length;
      if (!t || !(x >= 0 && y >= 0 && x <= nx - 1 && y <= ny - 1)) return null;
      const i = Math.min(Math.floor(x), nx - 2);
      const j = Math.min(Math.floor(y), ny - 2);
      const sum = [0, 0];
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const p = this.value(...t, (j + dy) * nx + i + dx);
        if (!p) return null;
        const w = (dx ? x - i : 1 - x + i) * (dy ? y - j : 1 - y + j);
        sum[0] += p[0] * w;
        sum[1] += p[1] * w;
      }
      return Mesh.wind(sum);
    }

    // 格子の点をそのまま頼む。cell_selectionを省くと、湖の上の点が近くの陸の点に替わる。
    static url({ lat, lon }) {
      const la = line(lat, STEP.lat);
      const lo = line(lon, STEP.lon);
      const q = {
        latitude: la.flatMap((a) => lo.map(() => a)).join(),
        longitude: la.flatMap(() => lo).join(),
        hourly: 'wind_speed_10m,wind_direction_10m',
        models: 'jma_msm',
        cell_selection: 'nearest',
        wind_speed_unit: 'ms',
        timeformat: 'unixtime',
        timezone: 'GMT',
        past_hours: 1,
        forecast_hours: 36,
      };
      return `https://api.open-meteo.com/v1/jma?${Object.entries(q).map((e) => e.join('=')).join('&')}`;
    }

    // APIの返事を読む。頼んだ点や時刻と違えば、使わずに例外にする。
    static parse(box, list) {
      const la = line(box.lat, STEP.lat);
      const lo = line(box.lon, STEP.lon);
      if (!Array.isArray(list) || list.length !== la.length * lo.length) throw new Error('点の数が違う');
      const time = list[0].hourly.time;
      if (time.length < 2 || time.some((t, i) => t !== time[0] + i * 3600)) throw new Error('時刻が違う');
      const u = time.map(() => []);
      const v = time.map(() => []);
      list.forEach(({ latitude, longitude, hourly, hourly_units: unit }, k) => {
        const lat = la[Math.floor(k / lo.length)];
        const lon = lo[k % lo.length];
        if (!(Math.abs(latitude - lat) < 0.01 && Math.abs(longitude - lon) < 0.01)) throw new Error('場所が違う');
        if (unit.wind_speed_10m !== 'm/s') throw new Error('単位が違う');
        if (hourly.time.length !== time.length || hourly.time[0] !== time[0]) throw new Error('時刻が違う');
        time.forEach((_, i) => {
          const s = hourly.wind_speed_10m[i];
          const from = hourly.wind_direction_10m[i]; // 吹いてくる向き
          const ok = num(s) && num(from);
          u[i].push(ok ? +(-s * Math.sin(from * RAD)).toFixed(2) : null);
          v[i].push(ok ? +(-s * Math.cos(from * RAD)).toFixed(2) : null);
        });
      });
      return { ...box, start: time[0], u, v };
    }
  }

  // 端末に残した予報が、いまの会場の格子と合う、壊れていない形か
  const sound = (d, { lat, lon }) => {
    const n = line(lat, STEP.lat).length * line(lon, STEP.lon).length;
    const rows = (w) => Array.isArray(w) && w.length > 1 && w.every((r) => Array.isArray(r) && r.length === n);
    return !!d && `${d.lat} ${d.lon}` === `${lat} ${lon}` && num(d.start) && num(d.got) && rows(d.u) && rows(d.v) && d.u.length === d.v.length;
  };

  const KEY = (venue) => `pilot-mesh-${venue.key}`;
  const clock = () => Date.now() / 1000;
  const japan = (t) => new Date((t + 9 * 3600) * 1000); // getUTC…で日本の時刻を読む

  // 画面で使う予報。取った予報があれば今の時刻で、無ければ見本を偽の飛行の時刻で出す。
  class Forecast {
    open(venue, now) {
      this.own = null;
      this.venue = venue;
      this.from = now;
      this.saved = null;
      try {
        const d = JSON.parse(localStorage.getItem(KEY(venue)));
        if (sound(d, venue.mesh)) this.saved = d; // 期限が切れていても、見本には替えずに「予報なし」とする
      } catch {
        // 読めなければ、見本を出す
      }
      this.use();
    }

    // 想定フライトが持っている予報。ある間は、それだけを使う。取った予報は消さない
    stage(own, now) {
      if (own || this.own) this.from = now;
      this.own = own || null;
      this.use();
    }

    use() {
      const d = this.own || this.saved || Sample?.[this.venue.key];
      this.mesh = d ? new Mesh(d) : null;
    }

    time(now) {
      if (this.own) return this.own.at + (now - this.from);
      return this.saved ? clock() : this.mesh.start + 15 * 3600 + (now - this.from); // 見本は、風が分かりやすい15時から
    }

    grid(now) {
      return this.mesh ? this.mesh.grid(this.time(now)) : [];
    }

    at(now, p) {
      return this.mesh && this.mesh.at(this.time(now), p);
    }

    label(now) {
      if (!this.grid(now).length) return '予報なし';
      const t = japan(this.time(now));
      if (this.own) return `想定の予報 ${Math.floor(this.time(now) / 3600)}:${String(Math.floor((this.time(now) / 60) % 60)).padStart(2, '0')}`;
      if (!this.saved) return `見本の予報 ${t.getUTCMonth() + 1}/${t.getUTCDate()} ${t.getUTCHours()}時`;
      const age = Math.floor((clock() - this.saved.got) / 3600);
      return `予報 ${t.getUTCHours()}:${String(t.getUTCMinutes()).padStart(2, '0')}${age ? `（${age}時間前に取得）` : ''}`;
    }

    // 取れたら ''、取れなければ短い理由、途中で会場が替わったらnullを返す。取れなくても、前の予報はそのまま使う。
    async load() {
      const { venue } = this;
      let d;
      try {
        const r = await fetch(Mesh.url(venue.mesh), { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error(`返事 ${r.status}`);
        d = { ...Mesh.parse(venue.mesh, await r.json()), got: clock() };
        if (!new Mesh(d).grid(d.got).length) throw new Error('今の値が無い');
      } catch {
        return venue === this.venue ? '取れない' : null;
      }
      try {
        localStorage.setItem(KEY(venue), JSON.stringify(d));
      } catch {
        // 残せなくても、いまの画面には出す
      }
      if (venue !== this.venue) return null;
      this.saved = d;
      this.use();
      return '';
    }
  }
  Forecast.credit = '　風の予報: 気象庁, Open-Meteo (CC BY 4.0)';

  if (node) module.exports = { Mesh, Forecast, sound };
  else Object.assign(root, { Mesh, Forecast });
})(typeof self === 'object' ? self : this);
