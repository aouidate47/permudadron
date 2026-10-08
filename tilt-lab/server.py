import json
import math
import os
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

PAGE = Path(__file__).parent / 'dist'
ROOMS = {}
LOCK = threading.Lock()
TTL = 3600
MAX_FRAME = 200_000                      # one JPEG still from the phone camera
STATES = ('landed', 'climbing', 'hovering', 'landing')
COMMANDS = ('takeoff', 'land')
HTML = 'text/html; charset=utf-8'
JS = 'text/javascript; charset=utf-8'
ASSETS = {'/': ('index.html', HTML), '/index.html': ('index.html', HTML),
          '/sync.js': ('sync.js', JS), '/hud.js': ('hud.js', JS)}


def expire(now):
    for key in list(ROOMS):
        if now - ROOMS[key]['created'] > TTL:
            del ROOMS[key]


def allowed(room, role, supplied):
    """True when `supplied` is the secret token of `role` ('viewer' = PC, 'sender' = phone)."""
    secret = room.get(role)
    return bool(secret) and secrets.compare_digest(supplied.encode(), secret.encode())


def bearer(headers):
    return headers.get('Authorization', '').removeprefix('Bearer ')


def valid_flight(flight):
    if not isinstance(flight, dict) or set(flight) != {'state', 'alt', 'battery'}:
        return False
    if flight['state'] not in STATES:
        return False
    for key, hi in (('alt', 500), ('battery', 100)):
        v = flight[key]
        if type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= hi:
            return False
    return True


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, data, mime='application/json', extra=None):
        blob = json.dumps(data).encode() if mime == 'application/json' else data
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(blob)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(blob)

    # ---------- GET: static files + the latest camera frame ----------
    def do_GET(self):
        url = urlsplit(self.path)
        if url.path in ASSETS:
            name, mime = ASSETS[url.path]
            return self.reply(200, (PAGE / name).read_bytes(), mime)
        if url.path == '/api/frame':
            return self.get_frame(url)
        self.reply(404, {'error': 'Not found'})

    def get_frame(self, url):
        query = parse_qs(url.query)
        code = query.get('code', [''])[0].upper()
        try:
            after = int(query.get('after', ['0'])[0])
        except ValueError:
            return self.reply(400, {'error': 'Invalid request'})
        deadline = time.monotonic() + 1.0
        while True:
            with LOCK:
                now = time.monotonic()
                expire(now)
                room = ROOMS.get(code)
                if not room:
                    return self.reply(404, {'error': 'Code not found or expired. Create a new code on the PC.'})
                if not allowed(room, 'viewer', bearer(self.headers)):
                    return self.reply(403, {'error': 'Session access denied'})
                if room['frame'] is not None and room['frame_seq'] > after:
                    frame, seq, age = room['frame'], room['frame_seq'], now - room['frame_at']
                    break
            if time.monotonic() >= deadline:
                return self.reply(204, b'', 'text/plain')       # nothing new
            time.sleep(0.02)
        self.reply(200, frame, 'image/jpeg', {'X-Frame-Seq': str(seq), 'X-Frame-Age': f'{age:.2f}'})

    # ---------- POST: pairing, tilt, flight status, commands, camera frames ----------
    def do_POST(self):
        if urlsplit(self.path).path == '/api/frame':
            return self.post_frame()
        try:
            n = int(self.headers.get('Content-Length', '0'))
            if not 0 < n <= 2048:
                return self.reply(400, {'error': 'Invalid request size'})
            data = json.loads(self.rfile.read(n))
            if not isinstance(data, dict):
                raise ValueError()
        except (ValueError, TypeError):
            return self.reply(400, {'error': 'Invalid request'})
        with LOCK:
            now = time.monotonic()
            expire(now)
            if self.path == '/api/create':
                if len(ROOMS) >= 50:
                    return self.reply(429, {'error': 'Too many sessions. Restart the server to clear them.'})
                code = secrets.token_hex(4).upper()
                while code in ROOMS:
                    code = secrets.token_hex(4).upper()
                room = {'created': now, 'viewer': secrets.token_urlsafe(24), 'sender': None,
                        'angles': None, 'flight': None, 'updated': None,
                        'command': None, 'seq': 0,
                        'frame': None, 'frame_seq': 0, 'frame_at': None}
                ROOMS[code] = room
                return self.reply(200, {'code': code, 'token': room['viewer']})
            code = str(data.get('code', '')).upper()
            room = ROOMS.get(code)
            if not room:
                return self.reply(404, {'error': 'Code not found or expired. Create a new code on the PC.'})
            if self.path == '/api/join':
                if room['sender']:
                    return self.reply(409, {'error': 'A phone is already paired. Create a new code on the PC.'})
                room['sender'] = secrets.token_urlsafe(24)
                return self.reply(200, {'token': room['sender'], 'seq': room['seq']})
            role = 'viewer' if self.path in ('/api/read', '/api/close', '/api/command') else 'sender'
            if not allowed(room, role, bearer(self.headers)):
                return self.reply(403, {'error': 'Session access denied'})
            if self.path == '/api/read':
                return self.reply(200, {'paired': bool(room['sender']), 'angles': room['angles'],
                                        'flight': room['flight'],
                                        'age': None if room['updated'] is None else now - room['updated']})
            if self.path == '/api/command':
                if data.get('command') not in COMMANDS:
                    return self.reply(400, {'error': 'Unknown command'})
                room['command'] = data['command']
                room['seq'] += 1
                return self.reply(200, {'ok': True, 'seq': room['seq']})
            if self.path == '/api/push':
                angles = data.get('angles', {})
                limits = {'alpha': (0, 360), 'beta': (-180, 180), 'gamma': (-90, 90)}
                if not isinstance(angles, dict) or set(angles) != set(limits):
                    return self.reply(400, {'error': 'Invalid angles'})
                for k, (lo, hi) in limits.items():
                    v = angles[k]
                    if v is not None and (type(v) not in (int, float) or not math.isfinite(v) or not lo <= v <= hi):
                        return self.reply(400, {'error': 'Invalid angle value'})
                flight = data.get('flight')
                if flight is not None and not valid_flight(flight):
                    return self.reply(400, {'error': 'Invalid flight status'})
                room['angles'], room['updated'] = angles, now
                if flight is not None:
                    room['flight'] = flight
                # the phone learns about PC commands from this reply
                return self.reply(200, {'ok': True, 'command': room['command'], 'seq': room['seq']})
            if self.path == '/api/close':
                del ROOMS[code]
                return self.reply(200, {'ok': True})
            if self.path == '/api/leave':
                room['sender'] = room['angles'] = room['flight'] = room['updated'] = room['frame'] = None
                return self.reply(200, {'ok': True})
            self.reply(404, {'error': 'Not found'})

    def post_frame(self):
        try:
            n = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            n = 0
        if not 0 < n <= MAX_FRAME:
            return self.reply(400, {'error': 'Invalid frame size'})
        body = self.rfile.read(n)
        if len(body) != n or body[:3] != b'\xff\xd8\xff':
            return self.reply(400, {'error': 'Frame must be a JPEG image'})
        code = self.headers.get('X-Code', '').upper()
        with LOCK:
            now = time.monotonic()
            expire(now)
            room = ROOMS.get(code)
            if not room:
                return self.reply(404, {'error': 'Code not found or expired. Create a new code on the PC.'})
            if not allowed(room, 'sender', bearer(self.headers)):
                return self.reply(403, {'error': 'Session access denied'})
            room['frame'], room['frame_at'] = body, now
            room['frame_seq'] += 1          # never reset, so the PC can always tell what is new
        self.reply(200, {'ok': True})


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 8765))
    print(f'Tilt Lab running on port {port}', flush=True)
    ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
