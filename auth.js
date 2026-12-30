import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

export const SESSION_COOKIE_NAME = 'cm_session';
const BCRYPT_ROUNDS = 12;
const DEFAULT_SESSION_TTL_HOURS = Number(process.env.SESSION_TTL_HOURS || 168); // 7 days
const RESET_TOKEN_TTL_MINUTES = 30;

export function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function generateSecureToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export function verifyPassword(password, passwordHash) {
  return bcrypt.compare(password, passwordHash);
}

export function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    bio: row.bio || '',
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createSession(db, userId, userAgent = '') {
  const rawToken = generateSecureToken();
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + DEFAULT_SESSION_TTL_HOURS * 60 * 60 * 1000);
  const id = crypto.randomUUID();

  db.prepare(`
    INSERT INTO sessions (id, token_hash, user_id, user_agent, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, tokenHash, userId, String(userAgent).slice(0, 255), expiresAt.toISOString(), now.toISOString());

  return { rawToken, expiresAt, id };
}

export function getSessionUser(db, rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = hashToken(rawToken);
  const row = db.prepare(`
    SELECT s.id AS session_id, s.expires_at, u.*
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash);

  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    return null;
  }

  return {
    sessionId: row.session_id,
    user: sanitizeUser(row),
  };
}

export function deleteSessionByToken(db, rawToken) {
  if (!rawToken) return;
  const tokenHash = hashToken(rawToken);
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function createPasswordResetToken(db, userId) {
  // Invalidate prior unused reset tokens for this user
  db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL').run(userId);
  const rawToken = generateSecureToken();
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + RESET_TOKEN_TTL_MINUTES * 60 * 1000);
  const id = crypto.randomUUID();

  db.prepare(`
    INSERT INTO password_reset_tokens (id, token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, tokenHash, userId, expiresAt.toISOString(), now.toISOString());

  return { rawToken, expiresAt };
}

export function consumePasswordResetToken(db, rawToken) {
  const tokenHash = hashToken(rawToken);
  const row = db.prepare(`
    SELECT * FROM password_reset_tokens WHERE token_hash = ?
  `).get(tokenHash);

  if (!row) return null;
  if (row.used_at) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;

  db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ?')
    .run(new Date().toISOString(), row.id);

  // Revoke all existing sessions for security when password is reset
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);

  return row.user_id;
}

export function getCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true',
    path: '/',
    maxAge: DEFAULT_SESSION_TTL_HOURS * 60 * 60 * 1000,
  };
}

export function requireAuth(db) {
  return (req, res, next) => {
    const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const token = cookieToken || bearerToken;

    const session = getSessionUser(db, token);
    if (!session) {
      return res.status(401).json({ error: 'Authentication required. Please sign in.' });
    }
    req.user = session.user;
    req.sessionId = session.sessionId;
    next();
  };
}

/**
 * Checks if a user owns a project or has explicit share permission.
 * Returns { project, role: 'owner' | 'edit' | 'view' } or null.
 */
export function getProjectAccess(db, projectId, userId) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project) return null;

  if (project.owner_id === userId) {
    return { project, role: 'owner', canEdit: true, isOwner: true };
  }

  const share = db.prepare(`
    SELECT permission FROM project_shares
    WHERE project_id = ? AND shared_with_user_id = ?
  `).get(projectId, userId);

  if (share) {
    return {
      project,
      role: share.permission,
      canEdit: share.permission === 'edit',
      isOwner: false,
    };
  }

  return null;
}
