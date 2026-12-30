import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { createDatabase } from './db.js';
import {
  SESSION_COOKIE_NAME,
  hashPassword,
  verifyPassword,
  sanitizeUser,
  createSession,
  deleteSessionByToken,
  createPasswordResetToken,
  consumePasswordResetToken,
  getCookieOptions,
  requireAuth,
  getProjectAccess,
} from './auth.js';
import {
  registerSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  updateProfileSchema,
  createProjectSchema,
  updateProjectSchema,
  shareProjectSchema,
  saveCircuitSchema,
  generateCircuitSchema,
  validate,
} from './validation.js';
import { BOARDS, getBoardById } from './boardData.js';
import {
  recommendBoards,
  generateCircuitFromPrompt,
  validateCircuit,
  validateFirmwareCode,
} from './circuitEngine.js';

export function createApp(dbPath) {
  const db = createDatabase(dbPath);
  const app = express();

  app.use(helmet());
  app.use(
    cors({
      origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
      credentials: true,
    })
  );
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  // Simple in-memory rate limiter for auth endpoints
  const authAttempts = new Map();
  const rateLimitAuth = (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const windowMs = 60 * 1000;
    const entry = authAttempts.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }
    entry.count += 1;
    authAttempts.set(key, entry);
    if (entry.count > 60) {
      return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    }
    next();
  };

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'circuitmind-ai', boards: BOARDS.length });
  });

  // =========================
  // MODULE 1: AUTHENTICATION
  // =========================
  app.post('/api/auth/register', rateLimitAuth, async (req, res) => {
    const parsed = validate(registerSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const { name, email, password } = parsed.data;
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = await hashPassword(password);

    db.prepare(`
      INSERT INTO users (id, email, name, password_hash, bio, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', 'user', ?, ?)
    `).run(id, email, name, passwordHash, now, now);

    const session = createSession(db, id, req.headers['user-agent'] || '');
    res.cookie(SESSION_COOKIE_NAME, session.rawToken, getCookieOptions());

    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    return res.status(201).json({
      user: sanitizeUser(userRow),
      token: session.rawToken,
    });
  });

  app.post('/api/auth/login', rateLimitAuth, async (req, res) => {
    const parsed = validate(loginSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const { email, password } = parsed.data;
    const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!userRow) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const ok = await verifyPassword(password, userRow.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const session = createSession(db, userRow.id, req.headers['user-agent'] || '');
    res.cookie(SESSION_COOKIE_NAME, session.rawToken, getCookieOptions());

    return res.json({
      user: sanitizeUser(userRow),
      token: session.rawToken,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : null;
    deleteSessionByToken(db, cookieToken || bearer);
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth(db), (req, res) => {
    res.json({ user: req.user });
  });

  app.patch('/api/auth/profile', requireAuth(db), async (req, res) => {
    const parsed = validate(updateProfileSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const { name, bio, currentPassword, newPassword } = parsed.data;
    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!userRow) return res.status(404).json({ error: 'User not found.' });

    let nextPasswordHash = userRow.password_hash;
    if (newPassword) {
      if (!currentPassword) {
        return res.status(400).json({ error: 'Current password is required to set a new password.' });
      }
      const match = await verifyPassword(currentPassword, userRow.password_hash);
      if (!match) {
        return res.status(403).json({ error: 'Current password is incorrect.' });
      }
      nextPasswordHash = await hashPassword(newPassword);
    }

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE users
      SET name = ?, bio = ?, password_hash = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name ?? userRow.name,
      bio ?? userRow.bio,
      nextPasswordHash,
      now,
      req.user.id
    );

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    res.json({ user: sanitizeUser(updated) });
  });

  app.post('/api/auth/forgot-password', rateLimitAuth, (req, res) => {
    const parsed = validate(forgotPasswordSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const userRow = db.prepare('SELECT id FROM users WHERE email = ?').get(parsed.data.email);
    let devResetToken = null;
    if (userRow) {
      const { rawToken } = createPasswordResetToken(db, userRow.id);
      // Never leak tokens in production; return only in dev/test mode for local verification
      if (process.env.NODE_ENV !== 'production') {
        devResetToken = rawToken;
      }
    }

    res.json({
      message: 'If an account exists for that email, a password reset link has been prepared.',
      ...(devResetToken ? { devResetToken } : {}),
    });
  });

  app.post('/api/auth/reset-password', rateLimitAuth, async (req, res) => {
    const parsed = validate(resetPasswordSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const userId = consumePasswordResetToken(db, parsed.data.token);
    if (!userId) {
      return res.status(400).json({ error: 'Reset token is invalid or has expired.' });
    }

    const newHash = await hashPassword(parsed.data.newPassword);
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(newHash, new Date().toISOString(), userId);

    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.json({ ok: true, message: 'Password updated successfully. Please sign in with your new password.' });
  });

  // =====================================
  // MODULE 2: DEVELOPMENT BOARD LIBRARY
  // =====================================
  app.get('/api/boards', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const family = String(req.query.family || '').trim().toLowerCase();
    let list = BOARDS;
    if (family && family !== 'all') {
      list = list.filter((b) => b.family.toLowerCase() === family);
    }
    if (q) {
      list = list.filter(
        (b) =>
          b.name.toLowerCase().includes(q) ||
          b.processor.toLowerCase().includes(q) ||
          b.manufacturer.toLowerCase().includes(q)
      );
    }
    res.json({ boards: list });
  });

  app.get('/api/boards/:id', (req, res) => {
    const board = getBoardById(req.params.id);
    if (!board) return res.status(404).json({ error: 'Board not found.' });
    res.json({ board });
  });

  // =====================================
  // MODULE 3: BOARD-AWARE GENERATION
  // =====================================
  app.post('/api/generate', requireAuth(db), (req, res) => {
    const parsed = validate(generateCircuitSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    try {
      const result = generateCircuitFromPrompt(parsed.data.prompt, parsed.data.boardId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/boards/recommend', requireAuth(db), (req, res) => {
    const prompt = String(req.body?.prompt || '');
    res.json({ recommendations: recommendBoards(prompt) });
  });

  app.post('/api/validate-firmware', requireAuth(db), (req, res) => {
    res.json(validateFirmwareCode(req.body?.code || ''));
  });

  // =====================================
  // PROJECTS (Private by default + Owner-only sharing)
  // =====================================
  app.get('/api/projects', requireAuth(db), (req, res) => {
    const own = db.prepare(`
      SELECT p.*, u.name AS owner_name, u.email AS owner_email, 'owner' AS access_role,
        (SELECT COUNT(*) FROM circuits c WHERE c.project_id = p.id) AS circuit_count,
        (SELECT COUNT(*) FROM simulation_history s WHERE s.project_id = p.id) AS sim_count
      FROM projects p
      JOIN users u ON u.id = p.owner_id
      WHERE p.owner_id = ?
      ORDER BY p.updated_at DESC
    `).all(req.user.id);

    const shared = db.prepare(`
      SELECT p.*, u.name AS owner_name, u.email AS owner_email, ps.permission AS access_role,
        (SELECT COUNT(*) FROM circuits c WHERE c.project_id = p.id) AS circuit_count,
        (SELECT COUNT(*) FROM simulation_history s WHERE s.project_id = p.id) AS sim_count
      FROM project_shares ps
      JOIN projects p ON p.id = ps.project_id
      JOIN users u ON u.id = p.owner_id
      WHERE ps.shared_with_user_id = ?
      ORDER BY p.updated_at DESC
    `).all(req.user.id);

    res.json({ projects: own, sharedProjects: shared });
  });

  app.post('/api/projects', requireAuth(db), (req, res) => {
    const parsed = validate(createProjectSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const board = getBoardById(parsed.data.boardId);
    if (!board) return res.status(400).json({ error: 'Selected development board does not exist.' });

    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO projects (id, owner_id, name, description, board_id, is_private, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, req.user.id, parsed.data.name, parsed.data.description, board.id, parsed.data.isPrivate ? 1 : 0, now, now);

    // Seed an initial starter circuit using the chosen board
    const starter = generateCircuitFromPrompt('LED status indicator', board.id);
    const circuitId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO circuits (id, project_id, name, board_id, graph_json, firmware_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(circuitId, id, 'Main Circuit', board.id, JSON.stringify(starter.graph), starter.firmwareCode, now, now);

    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    res.status(201).json({ project: { ...project, access_role: 'owner' }, circuitId });
  });

  app.get('/api/projects/:projectId', requireAuth(db), (req, res) => {
    const access = getProjectAccess(db, req.params.projectId, req.user.id);
    if (!access) {
      return res.status(403).json({ error: 'Access denied. You do not have permission to view this project.' });
    }

    const circuits = db.prepare('SELECT * FROM circuits WHERE project_id = ? ORDER BY updated_at DESC').all(access.project.id);
    const history = db.prepare('SELECT * FROM simulation_history WHERE project_id = ? ORDER BY created_at DESC LIMIT 25').all(access.project.id);
    const reports = db.prepare('SELECT * FROM reports WHERE project_id = ? ORDER BY created_at DESC LIMIT 25').all(access.project.id);
    const shares = access.isOwner
      ? db.prepare(`
          SELECT ps.id, ps.permission, ps.created_at, u.id AS user_id, u.name, u.email
          FROM project_shares ps
          JOIN users u ON u.id = ps.shared_with_user_id
          WHERE ps.project_id = ?
        `).all(access.project.id)
      : [];

    res.json({
      project: { ...access.project, access_role: access.role, canEdit: access.canEdit, isOwner: access.isOwner },
      board: getBoardById(access.project.board_id),
      circuits: circuits.map((c) => ({ ...c, graph: JSON.parse(c.graph_json) })),
      simulationHistory: history.map((h) => ({
        ...h,
        drcResult: JSON.parse(h.drc_result_json),
        pinStates: JSON.parse(h.pin_states_json),
      })),
      reports: reports.map((r) => ({ ...r, content: JSON.parse(r.content_json) })),
      shares,
    });
  });

  app.patch('/api/projects/:projectId', requireAuth(db), (req, res) => {
    const access = getProjectAccess(db, req.params.projectId, req.user.id);
    if (!access || !access.canEdit) {
      return res.status(403).json({ error: 'Access denied. Edit permission required.' });
    }
    const parsed = validate(updateProjectSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    if (parsed.data.boardId && !getBoardById(parsed.data.boardId)) {
      return res.status(400).json({ error: 'Invalid boardId.' });
    }

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE projects
      SET name = ?, description = ?, board_id = ?, is_private = ?, updated_at = ?
      WHERE id = ?
    `).run(
      parsed.data.name ?? access.project.name,
      parsed.data.description ?? access.project.description,
      parsed.data.boardId ?? access.project.board_id,
      typeof parsed.data.isPrivate === 'boolean' ? (parsed.data.isPrivate ? 1 : 0) : access.project.is_private,
      now,
      access.project.id
    );

    const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(access.project.id);
    res.json({ project: { ...updated, access_role: access.role } });
  });

  app.delete('/api/projects/:projectId', requireAuth(db), (req, res) => {
    const access = getProjectAccess(db, req.params.projectId, req.user.id);
    if (!access || !access.isOwner) {
      return res.status(403).json({ error: 'Only the project owner can delete this project.' });
    }
    db.prepare('DELETE FROM projects WHERE id = ?').run(access.project.id);
    res.json({ ok: true });
  });

  // Explicit owner-controlled sharing
  app.post('/api/projects/:projectId/share', requireAuth(db), (req, res) => {
    const access = getProjectAccess(db, req.params.projectId, req.user.id);
    if (!access || !access.isOwner) {
      return res.status(403).json({ error: 'Only the project owner can share this project.' });
    }
    const parsed = validate(shareProjectSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const target = db.prepare('SELECT id, name, email FROM users WHERE email = ?').get(parsed.data.email);
    if (!target) {
      return res.status(404).json({ error: 'No registered user found with that email.' });
    }
    if (target.id === req.user.id) {
      return res.status(400).json({ error: 'You already own this project.' });
    }

    const id = crypto.randomUUID();
    db.prepare(`
      INSERT INTO project_shares (id, project_id, shared_with_user_id, permission, granted_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, shared_with_user_id)
      DO UPDATE SET permission = excluded.permission
    `).run(id, access.project.id, target.id, parsed.data.permission, req.user.id, new Date().toISOString());

    res.status(201).json({ ok: true, sharedWith: target, permission: parsed.data.permission });
  });

  app.delete('/api/projects/:projectId/share/:userId', requireAuth(db), (req, res) => {
    const access = getProjectAccess(db, req.params.projectId, req.user.id);
    if (!access || !access.isOwner) {
      return res.status(403).json({ error: 'Only the project owner can revoke access.' });
    }
    db.prepare('DELETE FROM project_shares WHERE project_id = ? AND shared_with_user_id = ?')
      .run(access.project.id, req.params.userId);
    res.json({ ok: true });
  });

  // Save circuit + validate board DRC
  app.put('/api/projects/:projectId/circuit', requireAuth(db), (req, res) => {
    const access = getProjectAccess(db, req.params.projectId, req.user.id);
    if (!access || !access.canEdit) {
      return res.status(403).json({ error: 'Access denied. Edit permission required.' });
    }
    const parsed = validate(saveCircuitSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const board = getBoardById(parsed.data.boardId);
    if (!board) return res.status(400).json({ error: 'Invalid boardId.' });

    const now = new Date().toISOString();
    const existing = db.prepare('SELECT id FROM circuits WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1').get(access.project.id);
    let circuitId = existing?.id;

    if (circuitId) {
      db.prepare(`
        UPDATE circuits SET name = ?, board_id = ?, graph_json = ?, firmware_code = ?, updated_at = ?
        WHERE id = ?
      `).run(parsed.data.name, board.id, JSON.stringify(parsed.data.graph), parsed.data.firmwareCode, now, circuitId);
    } else {
      circuitId = crypto.randomUUID();
      db.prepare(`
        INSERT INTO circuits (id, project_id, name, board_id, graph_json, firmware_code, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(circuitId, access.project.id, parsed.data.name, board.id, JSON.stringify(parsed.data.graph), parsed.data.firmwareCode, now, now);
    }

    db.prepare('UPDATE projects SET board_id = ?, updated_at = ? WHERE id = ?').run(board.id, now, access.project.id);

    const drc = validateCircuit(parsed.data.graph, board);
    res.json({ circuitId, drc, updatedAt: now });
  });

  // Run electrical validation & simulation history snapshot + report
  app.post('/api/projects/:projectId/simulate', requireAuth(db), (req, res) => {
    const access = getProjectAccess(db, req.params.projectId, req.user.id);
    if (!access) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const circuit = db.prepare('SELECT * FROM circuits WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1').get(access.project.id);
    if (!circuit) return res.status(404).json({ error: 'No circuit found in this project.' });

    const board = getBoardById(req.body?.boardId || circuit.board_id);
    if (!board) return res.status(400).json({ error: 'Invalid board.' });

    const graph = req.body?.graph || JSON.parse(circuit.graph_json);
    const drc = validateCircuit(graph, board);
    const fwCheck = validateFirmwareCode(req.body?.firmwareCode ?? circuit.firmware_code);

    const pinStates = drc.pinAssignments.reduce((acc, a) => {
      acc[a.pinId] = /OUT|PWM|DRIVE/.test(a.signal) ? 'HIGH' : 'LOW';
      return acc;
    }, {});

    const status = drc.valid && fwCheck.valid ? 'validated' : 'failed_drc';
    const summary = drc.valid
      ? `Electrical checks passed on ${board.name}. Est. I/O current: ${drc.totalEstimatedCurrentMa} mA. (Note: no physical MCU cycle emulation claimed.)`
      : `DRC blocked simulation: ${drc.errors.length} error(s) found on ${board.name}.`;

    const now = new Date().toISOString();
    const simId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO simulation_history (id, circuit_id, project_id, board_id, status, drc_result_json, pin_states_json, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(simId, circuit.id, access.project.id, board.id, status, JSON.stringify({ ...drc, firmware: fwCheck }), JSON.stringify(pinStates), summary, now);

    const reportId = crypto.randomUUID();
    const reportContent = {
      boardName: board.name,
      processor: board.processor,
      logicVoltage: board.logicVoltage,
      drc,
      firmwareCheck: fwCheck,
      totalEstimatedCurrentMa: drc.totalEstimatedCurrentMa,
      generatedAt: now,
    };
    db.prepare(`
      INSERT INTO reports (id, simulation_id, project_id, title, content_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(reportId, simId, access.project.id, `${board.shortName} Verification Report`, JSON.stringify(reportContent), now);

    res.json({
      simulation: {
        id: simId,
        status,
        summary,
        drcResult: { ...drc, firmware: fwCheck },
        pinStates,
        created_at: now,
      },
      report: {
        id: reportId,
        title: `${board.shortName} Verification Report`,
        content: reportContent,
        created_at: now,
      },
    });
  });

  // Error handler (never leak stack traces or secrets)
  app.use((err, _req, res, _next) => {
    console.error('[CircuitMind API Error]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  });

  return { app, db };
}

// Start server when run directly
const isMain = process.argv[1] && process.argv[1].endsWith('server.js');
if (isMain) {
  const port = Number(process.env.PORT || 3001);
  const { app } = createApp();
  app.listen(port, () => {
    console.log(`CircuitMind AI backend listening on http://localhost:${port}`);
  });
}
