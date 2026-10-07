(() => {
  const $ = id => document.getElementById(id);
  let session = null, timer = null, sample = null, sampleAt = 0, busy = false, epoch = 0;
  let lastSeq = 0, cam = null, feedSeq = 0, feedUrl = null, feedAt = 0;

  // ---- simulated flight (runs on the phone, the PC only displays it) ----
  const CEILING = 10, CLIMB = 1.5, DESCEND = 1.2;          // metres, metres/second
  const DRAIN = 0.15, RECHARGE = 0.5;                       // battery % per second
  const MIN_TAKEOFF = 20, AUTO_LAND = 10;                   // battery %
  const flight = {state: 'landed', alt: 0, battery: 100, t: performance.now()};

  function stepFlight() {
    const now = performance.now(), dt = Math.min((now - flight.t) / 1000, 1);
    flight.t = now;
    if (flight.state === 'climbing') {
      flight.alt = Math.min(CEILING, flight.alt + CLIMB * dt);
      if (flight.alt >= CEILING) flight.state = 'hovering';
    } else if (flight.state === 'landing') {
      flight.alt = Math.max(0, flight.alt - DESCEND * dt);
      if (flight.alt <= 0) flight.state = 'landed';
    }
    if (flight.state === 'landed') flight.battery = Math.min(100, flight.battery + RECHARGE * dt);
    else flight.battery = Math.max(0, flight.battery - DRAIN * dt);
    if (flight.battery <= AUTO_LAND && (flight.state === 'climbing' || flight.state === 'hovering')) flight.state = 'landing';
  }
  function applyCommand(command) {
    if (command === 'takeoff' && flight.state === 'landed' && flight.battery > MIN_TAKEOFF) flight.state = 'climbing';
    else if (command === 'land' && (flight.state === 'climbing' || flight.state === 'hovering')) flight.state = 'landing';
  }
  const flightReport = () => ({state: flight.state, alt: Math.round(flight.alt * 10) / 10, battery: Math.round(flight.battery * 10) / 10});
  function resetFlight() { Object.assign(flight, {state: 'landed', alt: 0, battery: 100, t: performance.now()}); }

  const tell = message => { if ($('pairStatus').textContent !== message) $('pairStatus').textContent = message; };
  const alive = (current, version) => session === current && epoch === version;

  async function request(path, payload, token) {
    const response = await fetch('/api/' + path, {method:'POST', headers:{'Content-Type':'application/json', ...(token ? {'Authorization':'Bearer ' + token} : {})}, body:JSON.stringify(payload), signal:AbortSignal.timeout(5000)});
    let data;
    try { data = await response.json(); } catch { throw new Error('Start server.py instead of the old Python file server, then refresh.'); }
    if (!response.ok) throw new Error(data.error || 'Connection failed');
    return data;
  }

  function buttons() {
    $('host').disabled = busy || !!session;
    $('join').disabled = busy || !!session;
    $('disconnect').disabled = busy || !session;
    $('camera').disabled = busy || session?.role !== 'sender' || !!cam;
    $('takeoff').disabled = $('land').disabled = busy || session?.role !== 'viewer';
    $('pairCode').readOnly = !!session;
    for (const id of ['demo','enable']) $(id).disabled = session?.role === 'viewer';
  }

  // ---- phone: camera ----
  async function startCamera() {
    if (!session || session.role !== 'sender') { tell('Pair your phone with a PC code first, then start the camera.'); return; }
    if (cam) return;
    if (!navigator.mediaDevices?.getUserMedia) { tell('This browser cannot open the camera. Use Safari on your iPhone, over HTTPS.'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}, width:{ideal:640}, height:{ideal:480}}, audio:false});
      if (!session || session.role !== 'sender') { stream.getTracks().forEach(t => t.stop()); return; }
      $('cam').srcObject = stream;
      await $('cam').play();
      cam = {stream, canvas: document.createElement('canvas')};
      $('camBox').hidden = false;
      buttons();
      frameLoop(session, epoch, cam);
    } catch { tell('Camera not available. Allow camera access for this page in Safari, then try again.'); }
  }
  function stopCamera() {
    if (cam) { cam.stream.getTracks().forEach(t => t.stop()); $('cam').srcObject = null; cam = null; }
    $('camBox').hidden = true;
  }
  // grab a small JPEG from the video about 8 times a second and send it to the relay
  async function frameLoop(current, version, mine) {
    while (alive(current, version) && cam === mine) {
      const t0 = performance.now(), video = $('cam');
      try {
        if (video.videoWidth) {
          const w = 480, h = Math.round(w * video.videoHeight / video.videoWidth);
          mine.canvas.width = w; mine.canvas.height = h;
          mine.canvas.getContext('2d').drawImage(video, 0, 0, w, h);
          const blob = await new Promise(resolve => mine.canvas.toBlob(resolve, 'image/jpeg', 0.55));
          if (blob) {
            const response = await fetch('/api/frame', {method:'POST', headers:{'Content-Type':'image/jpeg', 'Authorization':'Bearer ' + current.token, 'X-Code':current.code}, body:blob, signal:AbortSignal.timeout(5000)});
            if (!response.ok) throw new Error('frame refused');
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, Math.max(30, 120 - (performance.now() - t0))));
    }
  }

  async function feedLoop(current, version) {
    while (alive(current, version)) {
      const t0 = performance.now();
      try {
        const response = await fetch('/api/frame?code=' + encodeURIComponent(current.code) + '&after=' + feedSeq, {headers:{'Authorization':'Bearer ' + current.token}, signal:AbortSignal.timeout(8000)});
        if (!alive(current, version)) return;
        if (response.status === 200) {
          const blob = await response.blob();
          if (!alive(current, version)) return;
          feedSeq = Number(response.headers.get('X-Frame-Seq')) || feedSeq;
          const url = URL.createObjectURL(blob);
          const next = new Image();
          next.src = url;
          let ok = true;
          try { await next.decode(); } catch { ok = false; }
          if (ok && alive(current, version)) {
            $('feed').src = url;
            if (feedUrl) URL.revokeObjectURL(feedUrl);
            feedUrl = url; feedAt = Date.now();
          } else URL.revokeObjectURL(url);
        }
      } catch {}
      $('fpv').classList.toggle('live', Date.now() - feedAt < 6000);
      await new Promise(r => setTimeout(r, Math.max(10, 40 - (performance.now() - t0))));
    }
  }
  function hideFeed() {
    $('fpv').hidden = true; $('fpv').classList.remove('live'); $('feed').removeAttribute('src');
    if (feedUrl) { URL.revokeObjectURL(feedUrl); feedUrl = null; }
    feedSeq = 0; feedAt = 0;
  }

  async function disconnect() {
    const old = session;
    ++epoch; session = null; clearTimeout(timer); sample = null; stopCamera(); resetFlight(); hideFeed(); buttons();
    if (old) { try { await request(old.role === 'viewer' ? 'close' : 'leave', {code:old.code}, old.token); } catch {} }
    $('demo').click();
    tell('Disconnected. Create a new pairing code to start again.');
  }

  async function loop(current, version) {
    if (!alive(current, version)) return;
    try {
      if (current.role === 'viewer') {
        const data = await request('read', {code:current.code}, current.token);
        if (!alive(current, version)) return;
        window.dispatchEvent(new CustomEvent('flight-remote', {detail:{flight:data.flight, age:data.age, paired:data.paired}}));
        if (data.angles && data.age < 3) {
          window.dispatchEvent(new CustomEvent('tilt-remote', {detail:data.angles}));
          $('enable').disabled = true;
          tell('Connected · displaying phone tilt');
        } else {
          tell(data.paired ? 'Paired · waiting for fresh readings. Keep Safari open and enable phone sensors.' : 'Waiting for your phone · code ' + current.code);
        }
      } else {
        stepFlight();
        window.dispatchEvent(new CustomEvent('flight-remote',{detail:{flight:flightReport(),age:0,paired:true}}));
        if (sample && Date.now() - sampleAt < 1500) {
          const reply = await request('push', {code:current.code, angles:sample, flight:flightReport()}, current.token);
          if (!alive(current, version)) return;
          if (reply.seq > lastSeq) { lastSeq = reply.seq; applyCommand(reply.command); }
          tell('Connected · sharing tilt' + (cam ? ' and camera' : '') + ' · ' + flight.state + ' ' + flight.alt.toFixed(1) + ' m · battery ' + Math.round(flight.battery) + '%');
        } else tell('Paired · tap Enable phone sensors and keep this page open.');
      }
    } catch (error) {
      if (!alive(current, version)) return;
      tell(error.message + ' If needed, disconnect and create a new code.');
    }
    if (alive(current, version)) timer = setTimeout(() => loop(current, version), 150);
  }

  async function pair(role) {
    if (busy || session) return;
    const code = $('pairCode').value.trim().toUpperCase();
    if (role === 'sender' && !/^[0-9A-F]{8}$/.test(code)) { tell('Enter the eight-character code shown on your PC.'); return; }
    busy = true; buttons();
    try {
      const data = await request(role === 'viewer' ? 'create' : 'join', role === 'viewer' ? {} : {code});
      session = {role, code:data.code || code, token:data.token};
      lastSeq = data.seq || 0;                     // ignore commands sent before this phone joined
      resetFlight();
      const version = ++epoch;
      if (role === 'viewer') {
        $('demo').click(); $('sliders').hidden = true; $('status').textContent = 'Waiting for your paired phone.';
        $('fpv').hidden = false; $('fpv').classList.remove('live');
        feedLoop(session, version);
      }
      $('pairCode').value = session.code;
      loop(session, version);
    } catch (error) { tell(error.message); }
    finally { busy = false; buttons(); }
  }

  async function send(command) {
    if (!session || session.role !== 'viewer') return;
    try { await request('command', {code:session.code, command}, session.token); tell('Command sent: ' + command); }
    catch (error) { tell(error.message); }
  }

  window.addEventListener('tilt-sample', event => { sample = event.detail; sampleAt = Date.now(); });
  $('host').onclick = () => pair('viewer');
  $('join').onclick = () => pair('sender');
  $('camera').onclick = startCamera;
  $('takeoff').onclick = () => send('takeoff');
  $('land').onclick = () => send('land');
  $('disconnect').onclick = disconnect;
  $('demo').addEventListener('click', () => {sample=null;sampleAt=0;});
  window.addEventListener('pagehide', () => { clearTimeout(timer); ++epoch; stopCamera(); });
})();
