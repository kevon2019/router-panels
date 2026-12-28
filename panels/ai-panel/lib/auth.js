import crypto from 'node:crypto';

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

export class Auth {
  constructor(config) {
    this.config = config;
    this.sessions = new Map();
    this.failures = new Map();
    this.passwordDigest = sha256(config.accessPassword);
  }

  _cleanup() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    for (const [ip, entry] of this.failures) {
      if (entry.resetAt <= now) this.failures.delete(ip);
    }
  }

  checkRateLimit(ip) {
    this._cleanup();
    const entry = this.failures.get(ip);
    if (!entry) return { allowed: true };
    if (entry.count < 10) return { allowed: true };
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000)) };
  }

  _recordFailure(ip) {
    const now = Date.now();
    const entry = this.failures.get(ip);
    if (!entry || entry.resetAt <= now) {
      this.failures.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    } else {
      entry.count += 1;
    }
  }

  _clearFailures(ip) {
    this.failures.delete(ip);
  }

  verifyPassword(password) {
    const candidate = sha256(password ?? '');
    return candidate.length === this.passwordDigest.length && crypto.timingSafeEqual(candidate, this.passwordDigest);
  }

  verifyMcpKey(ip, key) {
    const rate = this.checkRateLimit(ip);
    if (!rate.allowed) return { ok: false, error: 'too_many_attempts', retryAfter: rate.retryAfter };
    if (!this.verifyPassword(key)) {
      this._recordFailure(ip);
      return { ok: false, error: 'invalid_key' };
    }
    this._clearFailures(ip);
    return { ok: true };
  }

  login(ip, password) {
    const rate = this.checkRateLimit(ip);
    if (!rate.allowed) return { ok: false, error: 'too_many_attempts', retryAfter: rate.retryAfter };
    if (!this.verifyPassword(password)) {
      this._recordFailure(ip);
      return { ok: false, error: 'invalid_token' };
    }
    this._clearFailures(ip);
    this._cleanup();
    const id = crypto.randomBytes(32).toString('hex');
    this.sessions.set(id, { expiresAt: Date.now() + this.config.cookieMaxAgeSeconds * 1000, ip });
    return { ok: true, id };
  }

  getSessionId(req) {
    const cookieName = this.config.sessionCookie;
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const name = part.slice(0, idx).trim();
      if (name === cookieName) return decodeURIComponent(part.slice(idx + 1).trim());
    }
    return null;
  }

  isAuthenticated(req) {
    this._cleanup();
    const id = this.getSessionId(req);
    if (!id) return false;
    const session = this.sessions.get(id);
    if (!session) return false;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return false;
    }
    return true;
  }

  logout(req) {
    const id = this.getSessionId(req);
    if (id) this.sessions.delete(id);
  }

  cookieFor(id, secure) {
    const parts = [
      `${this.config.sessionCookie}=${encodeURIComponent(id)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${this.config.cookieMaxAgeSeconds}`,
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  clearCookie(secure) {
    const parts = [
      `${this.config.sessionCookie}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }
}
