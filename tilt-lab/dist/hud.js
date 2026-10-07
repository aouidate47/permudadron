(() => {
  'use strict';
  const $ = id => document.getElementById(id), D = Math.PI / 180, fpv = $('fpv'), hz = $('horizon');
  const S = {state:'landed', alt:0, bat:null, link:'NO PHONE', p:0, r:0, hdg:0, off:0, speed:0, vs:0, dist:0, flown:0, lastAlt:null, lastAt:0, wx:null, wxErr:'Allow location', t:0};
  const set = (id, text) => { const e = $(id); if (e.textContent !== text) e.textContent = text; };

  // ---- settings panel ----
  const panel = on => {
    document.body.classList.toggle('settings', on);
    $('gear').setAttribute('aria-expanded', String(on));
    $('gear').setAttribute('aria-label', on ? 'Close settings' : 'Open settings');
  };
  $('gear').addEventListener('click', () => panel(!document.body.classList.contains('settings')));
  $('closePanel').addEventListener('click', () => panel(false));
  $('scrim').addEventListener('click', () => panel(false));
  window.addEventListener('keydown', e => { if (e.key === 'Escape') panel(false); });
  panel(true); // open on start so you can pair right away

  // phone angles -> camera pitch (looking up = +) and horizon roll
  function attitude(a) {
    if (!a) return;
    if (Number.isFinite(a.alpha)) S.hdg = a.alpha;
    if (!Number.isFinite(a.beta) || !Number.isFinite(a.gamma)) return;
    const b = a.beta * D, g = a.gamma * D;
    const ux = -Math.cos(b) * Math.sin(g), uy = Math.sin(b), uz = Math.cos(b) * Math.cos(g);
    S.p = Math.asin(Math.max(-1, Math.min(1, -uz))) / D;
    S.r = Math.atan2(ux, uy) / D;
  }
  function flight(d) {
    if (!d) return;
    S.link = !d.paired ? 'NO PHONE' : (d.age == null || d.age > 3) ? 'LINK LOST' : 'LINK OK';
    const f = d.flight; if (!f) return;
    const now = performance.now();
    if (S.lastAlt === null) { S.lastAlt = f.alt; S.lastAt = now; }
    else if (now - S.lastAt > 80) { S.vs += ((f.alt - S.lastAlt) / ((now - S.lastAt) / 1000) - S.vs) * .4; S.lastAlt = f.alt; S.lastAt = now; }
    S.state = f.state; S.alt = f.alt; S.bat = f.battery;
  }
  window.addEventListener('tilt-sample', e => attitude(e.detail));   // phone
  window.addEventListener('tilt-remote', e => attitude(e.detail));   // PC
  window.addEventListener('flight-remote', e => flight(e.detail));   // PC (from relay) and phone (local simulation)
  $('zero').addEventListener('click', () => { S.off = S.hdg; });
  $('reset').addEventListener('click', () => { S.off = 0; });

  // ---- weather (real, from open-meteo, using this device's approximate location) ----
  let started = false, busy = false, wxAt = 0;
  const sky = c => c === 0 ? 'Clear' : c <= 3 ? 'Cloudy' : c <= 48 ? 'Fog' : c <= 67 ? 'Rain' : c <= 77 ? 'Snow' : c <= 82 ? 'Showers' : 'Storm';
  function weather() {
    started = true;
    if (busy || Date.now() - wxAt < 6e5 || !navigator.geolocation) return;
    busy = true;
    navigator.geolocation.getCurrentPosition(async p => {
      try {
        const u = 'https://api.open-meteo.com/v1/forecast?latitude=' + p.coords.latitude.toFixed(2) + '&longitude=' + p.coords.longitude.toFixed(2) + '&current=temperature_2m,wind_speed_10m,weather_code&wind_speed_unit=kmh';
        const c = (await (await fetch(u, {signal: AbortSignal.timeout(8000)})).json()).current;
        S.wx = {t:c.temperature_2m, w:c.wind_speed_10m, c:c.weather_code}; wxAt = Date.now();
      } catch { S.wxErr = 'No data'; }
      busy = false;
    }, () => { S.wxErr = 'No location'; busy = false; }, {maximumAge:6e5, timeout:10000});
  }
  for (const id of ['host', 'join', 'enable']) $(id).addEventListener('click', weather);
  setInterval(() => { if (started) weather(); }, 60000);

  // ---- phone: show its own camera in the same HUD ----
  const cam = $('cam');
  cam.addEventListener('playing', () => { fpv.hidden = false; fpv.classList.add('cam', 'live'); panel(false); });
  cam.addEventListener('emptied', () => { fpv.classList.remove('cam', 'live'); fpv.hidden = true; });

  // reset instruments whenever the view closes
  new MutationObserver(() => {
    if (!fpv.hidden) return;
    Object.assign(S, {state:'landed', alt:0, bat:null, link:'NO PHONE', speed:0, vs:0, dist:0, flown:0, lastAlt:null});
  }).observe(fpv, {attributes:true, attributeFilter:['hidden']});

  // compass tape: a tick every 10 degrees, three laps so it wraps smoothly
  const TK = 2.2; let tape = '';
  for (let d = 0; d < 1080; d += 10) {
    const m = d % 90 === 0, n = ['N', 'E', 'S', 'W'][(d / 90) % 4];
    tape += '<i class="' + (m ? 'mj' : '') + '" style="left:' + d * TK + 'px"></i>' + (m ? '<em style="left:' + d * TK + 'px">' + n + '</em>' : '');
  }
  $('tapeIn').innerHTML = tape;

  function render() {
    const now = performance.now(), dt = Math.min((now - (S.t || now)) / 1000, .5); S.t = now;
    const fly = S.state !== 'landed';
    // simulated speed: the more you tilt, the faster it goes (45 km/h max)
    const target = fly ? Math.min(45, Math.max(0, Math.hypot(S.p, S.r) - 3) * .9) : 0;
    S.speed += (target - S.speed) * Math.min(1, dt * 3);
    S.dist += S.speed / 3.6 * dt;
    if (fly) S.flown += dt;
    if (fpv.hidden) return;
    const ppd = Math.max(3, fpv.clientHeight / 60);
    fpv.style.setProperty('--ppd', ppd + 'px');
    hz.style.transform = 'translate(-50%,-50%) rotate(' + S.r + 'deg) translateY(' + S.p * ppd + 'px)';
    const q = S.link === 'LINK OK';
    set('hState', fly ? 'ARMED' : 'DISARMED');
    set('hMode', S.state.toUpperCase());
    set('hLink', S.link);
    set('hQ', q ? '100' : '0');
    $('hBars').dataset.q = q ? '4' : '0';
    set('hTime', Math.floor(S.flown / 60) + ':' + String(Math.floor(S.flown % 60)).padStart(2, '0'));
    set('hSpd', String(Math.round(S.speed)));
    const vs = Math.abs(S.vs) < .05 ? 0 : S.vs;
    set('hArrow', vs > 0 ? '↑' : vs < 0 ? '↓' : '–');
    set('hVs', Math.abs(vs).toFixed(1));
    set('hDist', String(Math.round(S.dist)));
    set('hAlt', S.alt.toFixed(1));
    set('hBat', S.bat == null ? '—' : String(Math.round(S.bat)));
    const cell = 3.3 + 0.9 * (S.bat == null ? 100 : S.bat) / 100;      // simulated 6-cell pack
    set('hCell', cell.toFixed(2)); set('hPack', (cell * 6).toFixed(1));
    const hd = ((S.hdg - S.off) % 360 + 360) % 360;
    set('hHdg', String(Math.round(hd) % 360).padStart(3, '0'));
    $('tapeIn').style.transform = 'translateX(' + (-(hd + 360) * TK) + 'px)';
    set('hTemp', S.wx ? Math.round(S.wx.t) + '°C' : '—');
    set('hWx', S.wx ? sky(S.wx.c) + ' · ' + Math.round(S.wx.w) + ' km/h' : S.wxErr);
  }
  setInterval(render, 100);
})();