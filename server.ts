import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { BACKTEST_STRATEGY_DEFINITIONS } from './src/backtest/strategies/index.ts';
import { TerminalRuntime } from './src/backend/runtime.ts';
import type {
  AuthUser,
  InstrumentSymbol,
  LiveConditionFilterMode,
  SignalDeleteScope,
  Timeframe,
} from './src/shared/types/index.ts';
import { isValidInstrument, isValidTimeframe } from './src/shared/validators/index.ts';

function readCliFlag(flagName: string): string | null {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flagName && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1);
    }
  }
  return null;
}

const cliPortRaw = readCliFlag('--port');
const cliHostRaw = readCliFlag('--host');
const envPortRaw =
  process.env.PORT &&
  process.env.NGINX_PORT &&
  process.env.PORT === process.env.NGINX_PORT
    ? undefined
    : process.env.PORT;
const PORT =
  Number(cliPortRaw || envPortRaw || process.env.DEFAULT_APP_PORT) || 3000;
const HOST = cliHostRaw || process.env.HOST || '0.0.0.0';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const SESSION_COOKIE_NAME = 'gbt_session';

interface AuthenticatedRequest extends Request {
  user?: AuthUser;
  authMode?: 'bearer' | 'cookie';
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function extractAuthCredentials(
  authorizationHeader: string | undefined,
  cookieHeader: string | undefined
): { token: string | null; mode: 'bearer' | 'cookie' | null } {
  if (typeof authorizationHeader === 'string') {
    const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) {
      return { token: match[1].trim(), mode: 'bearer' };
    }
  }
  const cookies = parseCookies(cookieHeader);
  if (cookies[SESSION_COOKIE_NAME]) {
    return { token: cookies[SESSION_COOKIE_NAME], mode: 'cookie' };
  }
  return { token: null, mode: null };
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0]?.trim().toLowerCase() === 'https';
  }
  return false;
}

function resolveOriginUrl(req: Request): string {
  const proto = isHttpsRequest(req) ? 'https' : 'http';
  const forwardedHost = req.headers['x-forwarded-host'];
  const hostHeader =
    (typeof forwardedHost === 'string' && forwardedHost.split(',')[0]?.trim()) ||
    req.headers.host ||
    `localhost:${PORT}`;
  return `${proto}://${hostHeader}`;
}

function buildSessionCookieHeader(token: string, maxAgeSec: number, isHttps: boolean): string {
  const encoded = encodeURIComponent(token);
  if (isHttps) {
    return `${SESSION_COOKIE_NAME}=${encoded}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${maxAgeSec}`;
  }
  return `${SESSION_COOKIE_NAME}=${encoded}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

function timingSafeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();
  private readonly maxAttempts = 25;
  private readonly windowMs = 60_000;

  public allow(ip: string): boolean {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = (this.attempts.get(ip) ?? []).filter((t) => t > cutoff);
    if (prev.length >= this.maxAttempts) {
      this.attempts.set(ip, prev);
      return false;
    }
    prev.push(now);
    this.attempts.set(ip, prev);
    if (this.attempts.size > 5000) {
      this.attempts.clear();
    }
    return true;
  }
}

function validateCookieOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== 'string') return true;
  try {
    const parsedOrigin = new URL(origin);
    const forwardedHost = req.headers['x-forwarded-host'];
    const expectedHost =
      (typeof forwardedHost === 'string' && forwardedHost.split(',')[0]?.trim()) ||
      req.headers.host;
    if (!expectedHost) return true;
    return parsedOrigin.host.toLowerCase() === expectedHost.toLowerCase();
  } catch {
    return false;
  }
}

async function bootstrapServer() {
  const runtime = new TerminalRuntime();
  const app = express();
  const httpServer = http.createServer(app);
  const rateLimiter = new LoginRateLimiter();

  app.set('trust proxy', true);
  app.use(express.json({ limit: '5mb' }));

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        // Allow same-origin / non-browser clients without wildcard credential exposure
        callback(null, origin || false);
      },
      credentials: true,
    },
  });
  runtime.attachSocketServer(io);

  // Socket.IO authentication middleware
  io.use((socket, next) => {
    const handshakeAuthToken =
      typeof socket.handshake.auth?.token === 'string'
        ? socket.handshake.auth.token.trim()
        : null;
    const { token: headerOrCookieToken } = extractAuthCredentials(
      typeof socket.handshake.headers.authorization === 'string'
        ? socket.handshake.headers.authorization
        : undefined,
      typeof socket.handshake.headers.cookie === 'string'
        ? socket.handshake.headers.cookie
        : undefined
    );
    const token = handshakeAuthToken || headerOrCookieToken;
    const user = runtime.authService.verifySession(token);
    if (!user) {
      next(new Error('Unauthorized'));
      return;
    }
    socket.data.user = user;
    next();
  });

  io.on('connection', (socket) => {
    socket.emit('terminal:overview', runtime.getOverview());

    socket.on(
      'subscribe:chart',
      async (payload: { symbol?: string; timeframe?: string } | undefined) => {
        const symRaw = String(payload?.symbol ?? 'XAUUSD').toUpperCase();
        const tfRaw = String(payload?.timeframe ?? '15m');
        const symbol: InstrumentSymbol = isValidInstrument(symRaw) ? symRaw : 'XAUUSD';
        const timeframe: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : '15m';

        for (const room of socket.rooms) {
          if (room.startsWith('chart:')) {
            await socket.leave(room);
          }
        }
        await socket.join(`chart:${symbol}:${timeframe}`);

        try {
          const snap = await runtime.getSnapshot(symbol, timeframe, false);
          socket.emit('analysis:snapshot', snap);
        } catch {
          // Snapshot fetch errors are surfaced via provider status
        }
      }
    );
  });

  // Auth middleware for protected /api/* routes
  const requireAuth = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const { token, mode } = extractAuthCredentials(
      req.headers.authorization,
      req.headers.cookie
    );
    const user = runtime.authService.verifySession(token);
    if (!user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (
      mode === 'cookie' &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase()) &&
      !validateCookieOrigin(req)
    ) {
      res.status(403).json({ error: 'Cross-origin cookie mutation rejected' });
      return;
    }
    req.user = user;
    req.authMode = mode ?? undefined;
    next();
  };

  // --- Health Endpoints ---
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      engine: 'node',
      timestamp: Date.now(),
    });
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      engine: 'node',
      strategiesCount: BACKTEST_STRATEGY_DEFINITIONS.length,
      timestamp: Date.now(),
    });
  });

  // --- Public Auth Endpoints ---
  app.get('/api/auth/session', (req, res) => {
    const { token } = extractAuthCredentials(req.headers.authorization, req.headers.cookie);
    const user = runtime.authService.verifySession(token);
    res.json({
      authenticated: Boolean(user),
      user,
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (!rateLimiter.allow(ip)) {
      res.status(429).json({ error: 'Too many login attempts. Please wait briefly.' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const emailRaw =
      typeof body.email === 'string'
        ? body.email
        : typeof body.username === 'string'
          ? body.username
          : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!emailRaw.trim() || !password) {
      res.status(400).json({ error: 'Email/username and password are required.' });
      return;
    }

    const result = runtime.authService.login(emailRaw, password);
    if (!result) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const maxAgeSec = Math.max(60, Math.floor((result.expiresAt - Date.now()) / 1000));
    res.setHeader(
      'Set-Cookie',
      buildSessionCookieHeader(result.token, maxAgeSec, isHttpsRequest(req))
    );
    res.json({
      ok: true,
      user: result.user,
      token: result.token,
      expiresAt: result.expiresAt,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const { token } = extractAuthCredentials(req.headers.authorization, req.headers.cookie);
    if (token) {
      runtime.authService.logout(token);
    }
    res.setHeader('Set-Cookie', buildSessionCookieHeader('', 0, isHttpsRequest(req)));
    res.json({ ok: true });
  });

  // --- MT5 EA Bridge Ingest (Token-Guarded via TERMINAL_API_TOKEN when configured) ---
  app.post('/api/mt5/bridge/ingest', (req, res) => {
    const configuredToken = process.env.TERMINAL_API_TOKEN?.trim();
    if (configuredToken) {
      const authHeader = req.headers.authorization;
      const bearer =
        typeof authHeader === 'string' && authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
      const customHeader =
        typeof req.headers['x-terminal-api-token'] === 'string'
          ? req.headers['x-terminal-api-token'].trim()
          : '';
      const candidate = bearer || customHeader;
      if (!candidate || !timingSafeTokenEquals(candidate, configuredToken)) {
        res.status(401).json({ error: 'Invalid or missing TERMINAL_API_TOKEN' });
        return;
      }
    }

    const body =
      req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const ingestRes = runtime.mt5Bridge.handleIngest(body);

    if (ingestRes.shouldBroadcastStatus) {
      io.emit('mt5:status', ingestRes.status);
    }
    if (ingestRes.execUpdated || ingestRes.commands.length > 0) {
      io.emit('mt5:execution', runtime.mt5Bridge.getOverview());
    }

    res.json({
      ok: true,
      receivedType: typeof body.type === 'string' ? body.type : 'heartbeat',
      connected: ingestRes.status.connected,
      timestamp: Date.now(),
      commands: ingestRes.commands,
    });
  });

  // --- Protected Terminal Overview, Market & Technical Analysis ---
  app.get('/api/overview', requireAuth, (_req, res) => {
    res.json(runtime.getOverview());
  });

  app.get('/api/providers/status', requireAuth, (_req, res) => {
    res.json(runtime.marketData.getAllProviderStatuses());
  });

  app.get('/api/settings', requireAuth, (_req, res) => {
    res.json(runtime.getTechnicalSettings());
  });

  app.put('/api/settings', requireAuth, (req, res) => {
    const updated = runtime.updateTechnicalSettings((req.body ?? {}) as Record<string, unknown>);
    res.json(updated);
  });

  app.get('/api/events', requireAuth, (_req, res) => {
    res.json(runtime.eventEngine.getEvents(undefined, 80));
  });

  app.get('/api/snapshot/:symbol/:timeframe', requireAuth, async (req, res) => {
    try {
      const symRaw = String(req.params.symbol || '').toUpperCase();
      const tfRaw = String(req.params.timeframe || '');
      if (!isValidInstrument(symRaw) || !isValidTimeframe(tfRaw)) {
        res.status(400).json({ error: 'Invalid instrument symbol or timeframe' });
        return;
      }
      const force = req.query.force === '1' || req.query.force === 'true';
      const snap = await runtime.getSnapshot(symRaw, tfRaw, force);
      res.json(snap);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to compute market snapshot',
      });
    }
  });

  app.get('/api/mtf/:symbol', requireAuth, async (req, res) => {
    try {
      const symRaw = String(req.params.symbol || '').toUpperCase();
      if (!isValidInstrument(symRaw)) {
        res.status(400).json({ error: 'Invalid instrument symbol' });
        return;
      }
      const mtf = await runtime.getMtfSummary(symRaw);
      res.json(mtf);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to compute multi-timeframe summary',
      });
    }
  });

  app.post('/api/dealing-range/:symbol/:timeframe', requireAuth, async (req, res) => {
    try {
      const symRaw = String(req.params.symbol || '').toUpperCase();
      const tfRaw = String(req.params.timeframe || '');
      if (!isValidInstrument(symRaw) || !isValidTimeframe(tfRaw)) {
        res.status(400).json({ error: 'Invalid instrument symbol or timeframe' });
        return;
      }
      const body = (req.body ?? {}) as { lookback?: unknown };
      const lookback =
        typeof body.lookback === 'number' && Number.isFinite(body.lookback)
          ? body.lookback
          : undefined;
      runtime.setDealingRangeLookback(symRaw, tfRaw, lookback);
      const snap = await runtime.getSnapshot(symRaw, tfRaw, false);
      res.json({ ok: true, dealingRange: snap.dealingRange });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to update dealing range',
      });
    }
  });

  app.get('/api/integrity/:symbol/:timeframe', requireAuth, async (req, res) => {
    try {
      const symRaw = String(req.params.symbol || '').toUpperCase();
      const tfRaw = String(req.params.timeframe || '');
      if (!isValidInstrument(symRaw) || !isValidTimeframe(tfRaw)) {
        res.status(400).json({ error: 'Invalid instrument symbol or timeframe' });
        return;
      }
      const report = await runtime.getMarketIntegrityReport(symRaw, tfRaw);
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Integrity check failed',
      });
    }
  });

  // --- Alerts ---
  app.get('/api/alerts', requireAuth, (_req, res) => {
    res.json({
      enabled: runtime.alertEngine.isEnabled(),
      rules: runtime.alertEngine.getRules(),
      history: runtime.alertEngine.getHistory(80),
    });
  });

  app.put('/api/alerts/enabled', requireAuth, (req, res) => {
    const enabled = Boolean((req.body as { enabled?: unknown })?.enabled);
    runtime.alertEngine.setEnabled(enabled);
    runtime.platformStore.setAlertSystemEnabled(enabled);
    io.emit('alert:enabled', { enabled });
    res.json({ ok: true, enabled });
  });

  app.put('/api/alerts/rules', requireAuth, (req, res) => {
    const rulesRaw = (req.body as { rules?: unknown })?.rules;
    if (!Array.isArray(rulesRaw)) {
      res.status(400).json({ error: 'rules array required' });
      return;
    }
    const rules = runtime.alertEngine.updateRules(rulesRaw);
    runtime.platformStore.saveAlertRules(rules);
    io.emit('alert:rules', rules);
    res.json({ rules });
  });

  app.post('/api/alerts/rules/reset', requireAuth, (_req, res) => {
    const rules = runtime.alertEngine.resetDefaultRules();
    runtime.platformStore.saveAlertRules(rules);
    io.emit('alert:rules', rules);
    res.json({ rules });
  });

  app.delete('/api/alerts/history', requireAuth, (_req, res) => {
    runtime.alertEngine.clearHistory();
    runtime.platformStore.clearAlertHistory();
    io.emit('alert:cleared', {});
    res.json({ ok: true, history: [] });
  });

  app.post('/api/alerts/test', requireAuth, (req, res) => {
    const body = (req.body ?? {}) as { symbol?: unknown; timeframe?: unknown; ruleId?: unknown };
    const symRaw = typeof body.symbol === 'string' ? body.symbol.toUpperCase() : 'XAUUSD';
    const tfRaw = typeof body.timeframe === 'string' ? body.timeframe : '15m';
    const symbol: InstrumentSymbol = isValidInstrument(symRaw) ? symRaw : 'XAUUSD';
    const timeframe: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : '15m';
    const ruleId = typeof body.ruleId === 'string' ? body.ruleId : undefined;
    const price = runtime.marketData.getQuote(symbol)?.price ?? 2650;

    const alert = runtime.alertEngine.triggerTestAlert(symbol, timeframe, price, ruleId);
    runtime.platformStore.saveAlertNotification(alert);
    io.emit('alert:triggered', alert);
    res.json({ ok: true, alert });
  });

  app.get('/api/alerts/zones', requireAuth, (_req, res) => {
    res.json({ zoneAlerts: runtime.alertEngine.getZoneAlerts() });
  });

  app.post('/api/alerts/zones/toggle', requireAuth, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const symRaw = String(body.symbol || '').toUpperCase();
    const tfRaw = String(body.timeframe || '');
    const zoneId = String(body.zoneId || '').trim();
    const label = String(body.label || '').trim();
    const kind = body.kind === 'support' ? 'support' : body.kind === 'resistance' ? 'resistance' : null;
    const upper = Number(body.upper);
    const lower = Number(body.lower);
    const midpoint = Number(body.midpoint);

    if (
      !isValidInstrument(symRaw) ||
      !isValidTimeframe(tfRaw) ||
      !zoneId ||
      !label ||
      !kind ||
      !Number.isFinite(upper) ||
      !Number.isFinite(lower) ||
      !Number.isFinite(midpoint)
    ) {
      res.status(400).json({ error: 'Invalid zone alert payload' });
      return;
    }

    const result = runtime.alertEngine.toggleZoneAlert({
      id: `zone_alert:${zoneId}`,
      symbol: symRaw,
      timeframe: tfRaw,
      zoneId,
      label,
      kind,
      upper,
      lower,
      midpoint,
    });
    io.emit('alert:zones', result.rules);
    res.json({ active: result.active, zoneAlerts: result.rules });
  });

  app.delete('/api/alerts/zones/:id', requireAuth, (req, res) => {
    const id = decodeURIComponent(String(req.params.id || '').trim());
    const zoneAlerts = runtime.alertEngine.removeZoneAlert(id);
    io.emit('alert:zones', zoneAlerts);
    res.json({ zoneAlerts });
  });

  // --- Signals & Live Strategy Basket ---
  app.get('/api/signals', requireAuth, (_req, res) => {
    res.json({
      signals: runtime.signalEngine.getSignals(),
      diagnostics: runtime.signalEngine.getDiagnostics(),
      performance: runtime.signalEngine.getPerformance(),
      settings: runtime.signalEngine.getSettings(),
      notifications: runtime.signalEngine.getNotifications(120),
      liveStrategyBasket: runtime.getLiveStrategyBasket(),
    });
  });

  app.post('/api/signals/evaluate', requireAuth, async (req, res) => {
    try {
      const rawSym = (req.body as { symbol?: unknown })?.symbol;
      const sym =
        typeof rawSym === 'string' && isValidInstrument(rawSym.toUpperCase())
          ? (rawSym.toUpperCase() as InstrumentSymbol)
          : undefined;
      const result = await runtime.evaluateSignalsForSymbol(sym);
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Signal evaluation failed',
      });
    }
  });

  app.post('/api/signals/:id/cancel', requireAuth, (req, res) => {
    const sigId = String(req.params.id || '').trim();
    const updated = runtime.signalEngine.cancelSignal(sigId);
    if (!updated) {
      res.status(404).json({ error: 'Signal not found' });
      return;
    }
    const performance = runtime.signalEngine.getPerformance();
    io.emit('signal:updated', updated);
    io.emit('signal:performance', performance);
    res.json({ signal: updated, performance });
  });

  app.post('/api/signals/delete-batch', requireAuth, (req, res) => {
    const body = (req.body ?? {}) as { ids?: unknown; signalIds?: unknown };
    const rawIds = Array.isArray(body.ids)
      ? body.ids
      : Array.isArray(body.signalIds)
        ? body.signalIds
        : [];
    const ids = rawIds.filter((id): id is string => typeof id === 'string');
    const out = runtime.deleteSignalsBulkAndEmit(ids);
    res.json(out);
  });

  app.delete('/api/signals/:id', requireAuth, (req, res) => {
    const sigId = String(req.params.id || '').trim();
    const out = runtime.deleteSignalAndEmit(sigId);
    if (!out.deleted) {
      res.status(404).json({ error: 'Signal not found' });
      return;
    }
    res.json(out);
  });

  app.delete('/api/signals', requireAuth, (req, res) => {
    const rawScope = String(req.query.scope || 'all');
    const scope: SignalDeleteScope =
      rawScope === 'closed' || rawScope === 'watching' ? rawScope : 'all';
    const out = runtime.clearSignalsAndEmit(scope);
    res.json(out);
  });

  app.get('/api/signals/settings', requireAuth, (_req, res) => {
    res.json(runtime.signalEngine.getSettings());
  });

  app.put('/api/signals/settings', requireAuth, (req, res) => {
    const updated = runtime.updateSignalSettingsAndPersist(
      (req.body ?? {}) as Record<string, unknown>
    );
    res.json(updated);
  });

  app.get('/api/signals/basket', requireAuth, (_req, res) => {
    res.json({ basket: runtime.getLiveStrategyBasket() });
  });

  app.put('/api/signals/basket', requireAuth, (req, res) => {
    try {
      const basket = runtime.updateLiveStrategyBasket(req.body ?? {});
      res.json({ basket });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update live strategy basket',
      });
    }
  });

  app.post('/api/signals/basket/remove-item', requireAuth, (req, res) => {
    const body = (req.body ?? {}) as {
      symbol?: unknown;
      timeframe?: unknown;
      strategyId?: unknown;
    };
    const symRaw = typeof body.symbol === 'string' ? body.symbol.toUpperCase() : '';
    const tfRaw = typeof body.timeframe === 'string' ? body.timeframe : '';
    if (!isValidInstrument(symRaw) || !isValidTimeframe(tfRaw)) {
      res.status(400).json({ error: 'Valid symbol and timeframe required' });
      return;
    }
    const strategyId =
      typeof body.strategyId === 'string' ? (body.strategyId as any) : undefined;
    const basket = runtime.removeBasketItem(symRaw, tfRaw, strategyId);
    res.json({ basket });
  });

  app.post('/api/signals/basket/arm-best', requireAuth, async (req, res) => {
    try {
      const result = await runtime.armBestStrategies(req.body ?? {});
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to arm best strategies',
      });
    }
  });

  app.delete('/api/signals/basket', requireAuth, (_req, res) => {
    runtime.clearLiveStrategyBasket();
    res.json({ ok: true });
  });

  // --- Backtesting, Discovery & Live Market Strategy Matching ---
  app.get('/api/backtest/strategies', requireAuth, (_req, res) => {
    res.json({ strategies: BACKTEST_STRATEGY_DEFINITIONS });
  });

  app.get('/api/backtest/runs', requireAuth, (_req, res) => {
    res.json({ runs: runtime.backtestStore.listRuns(40) });
  });

  app.get('/api/backtest/runs/:id', requireAuth, (req, res) => {
    const run = runtime.backtestStore.getRunById(String(req.params.id || '').trim());
    if (!run) {
      res.status(404).json({ error: 'Backtest run not found' });
      return;
    }
    res.json(run);
  });

  app.delete('/api/backtest/runs/:id', requireAuth, (req, res) => {
    const deleted = runtime.backtestStore.deleteRun(String(req.params.id || '').trim());
    if (!deleted) {
      res.status(404).json({ error: 'Backtest run not found' });
      return;
    }
    res.json({ ok: true, runs: runtime.backtestStore.listRuns(40) });
  });

  app.post('/api/backtest/run', requireAuth, async (req, res) => {
    try {
      const run = await runtime.runBacktest(req.body ?? {});
      res.json(run);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Backtest execution failed',
      });
    }
  });

  app.post('/api/backtest/basket', requireAuth, async (req, res) => {
    try {
      const result = await runtime.runBasketBacktest(req.body ?? {});
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Basket portfolio simulation failed',
      });
    }
  });

  app.get('/api/discovery/status', requireAuth, (_req, res) => {
    res.json({ progress: runtime.getDiscoveryProgress() });
  });

  app.get('/api/discovery/runs', requireAuth, (_req, res) => {
    res.json({ runs: runtime.backtestStore.listDiscoveryRuns(25) });
  });

  app.get('/api/discovery/runs/:runId/combinations/:comboKey', requireAuth, async (req, res) => {
    try {
      const runId = String(req.params.runId || '').trim();
      const comboKey = String(req.params.comboKey || '').trim();
      const detail = await runtime.inspectDiscoveryCombo(runId, comboKey);
      if (!detail) {
        res.status(404).json({ error: 'Discovery combination not found' });
        return;
      }
      res.json(detail);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to inspect combination detail',
      });
    }
  });

  app.get('/api/discovery/runs/:id', requireAuth, (req, res) => {
    const run = runtime.backtestStore.getDiscoveryRunById(String(req.params.id || '').trim());
    if (!run) {
      res.status(404).json({ error: 'Discovery scan run not found' });
      return;
    }
    res.json(run);
  });

  app.delete('/api/discovery/runs/:id', requireAuth, (req, res) => {
    const deleted = runtime.backtestStore.deleteDiscoveryRun(String(req.params.id || '').trim());
    if (!deleted) {
      res.status(404).json({ error: 'Discovery scan run not found' });
      return;
    }
    res.json({ ok: true, runs: runtime.backtestStore.listDiscoveryRuns(25) });
  });

  app.post('/api/discovery/scan', requireAuth, (req, res) => {
    try {
      const progress = runtime.startDiscoveryScan(req.body ?? {});
      res.json({ progress });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to launch discovery scan',
      });
    }
  });

  app.get('/api/live-market-strategy/:symbol/:timeframe', requireAuth, async (req, res) => {
    try {
      const symRaw = String(req.params.symbol || '').toUpperCase();
      const tfRaw = String(req.params.timeframe || '');
      if (!isValidInstrument(symRaw) || !isValidTimeframe(tfRaw)) {
        res.status(400).json({ error: 'Invalid instrument symbol or timeframe' });
        return;
      }
      const filterParam = String(req.query.filter || 'all');
      const filterMode: LiveConditionFilterMode =
        filterParam === 'matched_conditions' ? 'matched_conditions' : 'all';
      const limitRaw = Number(req.query.limit ?? 50);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 50;

      const report = await runtime.getLiveMarketStrategyReport(symRaw, tfRaw, filterMode, limit);
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Live market strategy evaluation failed',
      });
    }
  });

  app.get('/api/sr-analysis/:symbol/:timeframe', requireAuth, async (req, res) => {
    try {
      const symRaw = String(req.params.symbol || '').toUpperCase();
      const tfRaw = String(req.params.timeframe || '');
      if (!isValidInstrument(symRaw) || !isValidTimeframe(tfRaw)) {
        res.status(400).json({ error: 'Invalid instrument symbol or timeframe' });
        return;
      }
      const force = String(req.query.refresh || '').toLowerCase() === 'true';
      const report = await runtime.getAdvancedSRReport(symRaw, tfRaw, force);
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Support & Resistance analysis failed',
      });
    }
  });

  // --- Smart Breakout, Retest & Trendline Alert System ---
  app.get('/api/smart-alerts', requireAuth, (req, res) => {
    const symRaw = typeof req.query.symbol === 'string' ? req.query.symbol.toUpperCase() : '';
    const tfRaw = typeof req.query.timeframe === 'string' ? req.query.timeframe : '';
    const statusRaw = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : '';
    const alerts = runtime.smartAlertManager.getAlerts({
      symbol: isValidInstrument(symRaw) ? symRaw : undefined,
      timeframe: isValidTimeframe(tfRaw) ? tfRaw : undefined,
      status:
        statusRaw === 'ACTIVE' || statusRaw === 'TRIGGERED' || statusRaw === 'EXPIRED'
          ? statusRaw
          : undefined,
    });
    res.json({
      alerts,
      config: runtime.smartAlertManager.getConfig(),
    });
  });

  app.put('/api/smart-alerts/config', requireAuth, (req, res) => {
    const patch = (req.body ?? {}) as Record<string, unknown>;
    const updated = runtime.updateSmartAlertConfig(patch);
    res.json({ ok: true, config: updated });
  });

  app.post('/api/smart-alerts/config/reset', requireAuth, (_req, res) => {
    const config = runtime.resetSmartAlertConfig();
    res.json({ ok: true, config });
  });

  app.post('/api/smart-alerts/evaluate', requireAuth, async (req, res) => {
    try {
      const body = (req.body ?? {}) as { symbol?: unknown; timeframe?: unknown };
      const symRaw = typeof body.symbol === 'string' ? body.symbol.toUpperCase() : 'XAUUSD';
      const tfRaw = typeof body.timeframe === 'string' ? body.timeframe : '15m';
      const symbol: InstrumentSymbol = isValidInstrument(symRaw) ? symRaw : 'XAUUSD';
      const timeframe: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : '15m';
      const result = await runtime.evaluateSmartAlertsForSymbol(symbol, timeframe);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Smart alert evaluation failed',
      });
    }
  });

  app.post('/api/smart-alerts/:id/expire', requireAuth, (req, res) => {
    const id = String(req.params.id || '').trim();
    const updated = runtime.smartAlertManager.expireAlert(id, 'Expired by trader');
    if (!updated) {
      res.status(404).json({ error: 'Smart alert not found' });
      return;
    }
    runtime.broadcastSmartAlertsState();
    res.json({
      ok: true,
      alert: updated,
      alerts: runtime.smartAlertManager.getAlerts(),
    });
  });

  app.delete('/api/smart-alerts', requireAuth, (req, res) => {
    const scope = req.query.scope === 'all' ? 'all' : 'expired';
    runtime.smartAlertManager.clearAlerts(scope);
    runtime.broadcastSmartAlertsState();
    res.json({
      ok: true,
      alerts: runtime.smartAlertManager.getAlerts(),
    });
  });

  // --- Permanent S&R Signal History & Accuracy Ledger ---
  app.get('/api/sr-signals', requireAuth, (req, res) => {
    const symRaw = typeof req.query.symbol === 'string' ? req.query.symbol.toUpperCase() : '';
    const tfRaw = typeof req.query.timeframe === 'string' ? req.query.timeframe : '';
    const aPlusOnly = req.query.aPlusOnly === '1' || req.query.aPlusOnly === 'true';
    const filter = {
      symbol: isValidInstrument(symRaw) ? symRaw : undefined,
      timeframe: isValidTimeframe(tfRaw) ? tfRaw : undefined,
      aPlusOnly,
    };
    res.json({
      records: runtime.srSignalHistoryManager.getHistory(filter),
      stats: runtime.srSignalHistoryManager.getAccuracyStats(filter),
    });
  });

  app.delete('/api/sr-signals', requireAuth, (req, res) => {
    const scope = req.query.scope === 'closed' ? 'closed' : 'all';
    runtime.srSignalHistoryManager.clearHistory(scope);
    runtime.broadcastSRSignalHistory();
    res.json({
      ok: true,
      records: runtime.srSignalHistoryManager.getHistory(),
      stats: runtime.srSignalHistoryManager.getAccuracyStats(),
    });
  });

  // --- 24/7 Google Sheet Webhook Sync ---
  app.get('/api/sr-sheets/config', requireAuth, (_req, res) => {
    res.json(runtime.getSRSheetState());
  });

  app.put('/api/sr-sheets/config', requireAuth, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = runtime.srSheetSync.updateConfig({
      enabled: body.enabled,
      webhookUrl: body.webhookUrl,
      secretToken: body.secretToken,
      clearSecretToken: body.clearSecretToken,
      timeframes: body.timeframes,
      symbols: body.symbols,
      sheetTabName: body.sheetTabName,
      includeOutcomeUpdates: body.includeOutcomeUpdates,
    });
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    if (result.config.enabled) {
      void runtime.runBackgroundSRScan();
    }
    res.json(result);
  });

  app.post('/api/sr-sheets/test', requireAuth, async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        webhookUrl?: unknown;
        secretToken?: unknown;
        sheetTabName?: unknown;
      };
      const result = await runtime.srSheetSync.testConnection(
        typeof body.webhookUrl === 'string' ? body.webhookUrl : undefined,
        typeof body.secretToken === 'string' ? body.secretToken : undefined,
        typeof body.sheetTabName === 'string' ? body.sheetTabName : undefined
      );
      res.status(result.ok ? 200 : 400).json({
        ...result,
        status: runtime.srSheetSync.getStatus(),
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        message: err instanceof Error ? err.message : 'Google Sheet test connection failed',
      });
    }
  });

  app.post('/api/sr-sheets/sync-now', requireAuth, async (_req, res) => {
    try {
      await runtime.runBackgroundSRScan();
      const result = await runtime.srSheetSync.syncNow(
        runtime.srSignalHistoryManager.getHistory(),
        runtime.getReadyToTradeDedupeKeys()
      );
      res.status(result.ok ? 200 : 400).json({
        ...result,
        status: runtime.srSheetSync.getStatus(),
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        message: err instanceof Error ? err.message : 'Manual Google Sheet sync failed',
      });
    }
  });

  // --- Journal, Paper Trading & Risk Engine ---
  app.get('/api/journal', requireAuth, (_req, res) => {
    res.json({ entries: runtime.journalService.getAllEntries() });
  });

  app.patch('/api/journal/:id', requireAuth, (req, res) => {
    const id = String(req.params.id || '').trim();
    const updated = runtime.journalService.updateEntry(id, req.body ?? {});
    if (!updated) {
      res.status(404).json({ error: 'Journal entry not found' });
      return;
    }
    io.emit('journal:updated', updated);
    res.json({
      entry: updated,
      entries: runtime.journalService.getAllEntries(),
    });
  });

  app.delete('/api/journal/:id', requireAuth, (req, res) => {
    const id = String(req.params.id || '').trim();
    const deleted = runtime.journalService.deleteEntry(id);
    if (!deleted) {
      res.status(404).json({ error: 'Journal entry not found' });
      return;
    }
    res.json({
      ok: true,
      deletedId: id,
      entries: runtime.journalService.getAllEntries(),
    });
  });

  app.delete('/api/journal', requireAuth, (_req, res) => {
    const deletedCount = runtime.journalService.deleteAllEntries();
    res.json({ ok: true, deletedCount, entries: [] });
  });

  app.get('/api/paper/positions', requireAuth, (_req, res) => {
    res.json({ positions: runtime.executionGateway.getAllPositions() });
  });

  app.get('/api/paper/orders', requireAuth, (_req, res) => {
    res.json({ orders: runtime.executionGateway.getOrders() });
  });

  app.post('/api/paper/execute/:signalId', requireAuth, (req, res) => {
    const signalId = String(req.params.signalId || '').trim();
    const signal = runtime.signalEngine.getSignalById(signalId);
    if (!signal) {
      res.status(400).json({ error: 'Signal not found' });
      return;
    }
    const quote = runtime.marketData.getQuote(signal.symbol);
    const price = quote?.price && quote.price > 0 ? quote.price : signal.entryPrice;
    const result = runtime.executePaperSignal(signal, price);
    if (!result.success) {
      res.status(400).json({ error: result.rejectionReason || 'Paper execution rejected' });
      return;
    }
    res.json({
      ok: true,
      order: result.order,
      position: result.position,
      journalEntry: (result as { journalEntry?: unknown }).journalEntry,
      positions: runtime.executionGateway.getAllPositions(),
      orders: runtime.executionGateway.getOrders(),
      riskSnapshot: runtime.getRiskSnapshot(),
    });
  });

  app.post('/api/paper/execute-smart-setup', requireAuth, (req, res) => {
    const body = (req.body ?? {}) as { setupId?: unknown; setup?: any };
    const setupId = typeof body.setupId === 'string' ? body.setupId.trim() : undefined;
    const result = runtime.executeSmartSetupPaper({
      setupId,
      setup: body.setup,
    });
    if (!result.success) {
      res.status(400).json({ error: result.rejectionReason || 'Paper execution rejected' });
      return;
    }
    res.json({
      ok: true,
      order: result.order,
      position: result.position,
      journalEntry: (result as { journalEntry?: unknown }).journalEntry,
      positions: runtime.executionGateway.getAllPositions(),
      orders: runtime.executionGateway.getOrders(),
      riskSnapshot: runtime.getRiskSnapshot(),
    });
  });

  app.post('/api/paper/positions/:positionId/close', requireAuth, (req, res) => {
    const positionId = String(req.params.positionId || '').trim();
    const result = runtime.closePaperPositionManually(positionId);
    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      position: result.position,
      journalEntry: result.journalEntry,
      positions: runtime.executionGateway.getAllPositions(),
      orders: runtime.executionGateway.getOrders(),
      riskSnapshot: runtime.getRiskSnapshot(),
    });
  });

  app.post('/api/paper/reset', requireAuth, (req, res) => {
    const rawEq = (req.body as { startingEquity?: unknown })?.startingEquity;
    const startingEquity =
      typeof rawEq === 'number' && Number.isFinite(rawEq) && rawEq >= 100
        ? Math.min(100_000_000, rawEq)
        : undefined;
    const state = runtime.resetPaperAccount(startingEquity);
    res.json({ ok: true, ...state });
  });

  app.get('/api/risk/snapshot', requireAuth, (_req, res) => {
    res.json(runtime.getRiskSnapshot());
  });

  app.put('/api/risk/settings', requireAuth, (req, res) => {
    const riskSnapshot = runtime.updateRiskSettings(req.body ?? {});
    res.json({ ok: true, riskSnapshot });
  });

  app.post('/api/risk/kill-switch', requireAuth, (req, res) => {
    const body = (req.body ?? {}) as { engage?: unknown; reason?: unknown };
    const engage = body.engage !== false;
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : 'Operator triggered emergency kill switch';
    const riskSnapshot = runtime.setKillSwitch(engage, reason);
    res.json({ ok: true, riskSnapshot });
  });

  // --- MT5 Bridge & Execution Management ---
  app.get('/api/mt5/status', requireAuth, (_req, res) => {
    res.json(runtime.mt5Bridge.getStatus());
  });

  app.get('/api/mt5/execution', requireAuth, (_req, res) => {
    res.json(runtime.mt5Bridge.getOverview());
  });

  app.put('/api/mt5/execution/settings', requireAuth, (req, res) => {
    const settings = runtime.mt5Bridge.updateSettings(req.body ?? {});
    const overview = runtime.mt5Bridge.getOverview();
    io.emit('mt5:execution', overview);
    res.json({ ok: true, settings, overview });
  });

  app.post('/api/mt5/execution/execute/:signalId', requireAuth, (req, res) => {
    const signalId = String(req.params.signalId || '').trim();
    const signal = runtime.signalEngine.getSignalById(signalId);
    if (!signal) {
      res.status(400).json({ error: 'Signal not found' });
      return;
    }
    const quote = runtime.marketData.getQuote(signal.symbol);
    const price = quote?.price && quote.price > 0 ? quote.price : signal.entryPrice;
    const execRes = runtime.mt5Bridge.executeSignal(signal, price, false);
    if (!execRes.success) {
      res.status(400).json({ error: execRes.rejectionReason || 'MT5 execution rejected' });
      return;
    }
    const overview = runtime.mt5Bridge.getOverview();
    io.emit('mt5:execution', overview);
    res.json({ ok: true, trade: execRes.trade, command: execRes.command, overview });
  });

  app.post('/api/mt5/execution/trades/:tradeId/breakeven', requireAuth, (req, res) => {
    const tradeId = String(req.params.tradeId || '').trim();
    const out = runtime.mt5Bridge.moveTradeToBreakevenManual(tradeId);
    if (!out.success) {
      res.status(400).json({ error: out.error || 'Unable to move SL to breakeven' });
      return;
    }
    const overview = runtime.mt5Bridge.getOverview();
    io.emit('mt5:execution', overview);
    res.json({ ok: true, overview });
  });

  app.post('/api/mt5/execution/trades/:tradeId/trail-tp1', requireAuth, (req, res) => {
    const tradeId = String(req.params.tradeId || '').trim();
    const out = runtime.mt5Bridge.trailTradeToTp1Manual(tradeId);
    if (!out.success) {
      res.status(400).json({ error: out.error || 'Unable to trail SL to TP1' });
      return;
    }
    const overview = runtime.mt5Bridge.getOverview();
    io.emit('mt5:execution', overview);
    res.json({ ok: true, overview });
  });

  app.post('/api/mt5/execution/trades/close-all', requireAuth, (_req, res) => {
    runtime.mt5Bridge.closeAllTrades();
    const overview = runtime.mt5Bridge.getOverview();
    io.emit('mt5:execution', overview);
    res.json({ ok: true, overview });
  });

  app.post('/api/mt5/execution/trades/:tradeId/close', requireAuth, (req, res) => {
    const tradeId = String(req.params.tradeId || '').trim();
    const out = runtime.mt5Bridge.closeTradeManual(tradeId);
    if (!out.success) {
      res.status(400).json({ error: out.error || 'Unable to close MT5 trade' });
      return;
    }
    const overview = runtime.mt5Bridge.getOverview();
    io.emit('mt5:execution', overview);
    res.json({ ok: true, overview });
  });

  app.post('/api/mt5/execution/commands/:commandId/cancel', requireAuth, (req, res) => {
    const commandId = String(req.params.commandId || '').trim();
    const cmd = runtime.mt5Bridge.cancelPendingCommand(commandId);
    if (!cmd) {
      res.status(404).json({ error: 'Pending command not found' });
      return;
    }
    const overview = runtime.mt5Bridge.getOverview();
    io.emit('mt5:execution', overview);
    res.json({ ok: true, command: cmd, overview });
  });

  app.post('/api/mt5/test-ping', requireAuth, (req, res) => {
    const origin = resolveOriginUrl(req);
    res.json({
      ok: true,
      endpointReachable: true,
      allowedOrigin: origin,
      ingestUrl: `${origin}/api/mt5/bridge/ingest`,
      requiresApiToken: Boolean(process.env.TERMINAL_API_TOKEN?.trim()),
      status: runtime.mt5Bridge.getStatus(),
      timestamp: Date.now(),
    });
  });

  app.get('/api/mt5/ea/download', requireAuth, (req, res) => {
    const eaPath = path.resolve(process.cwd(), 'mt5', 'GoldBtcTerminalBridge.mq5');
    if (!fs.existsSync(eaPath)) {
      res.status(404).json({ error: 'GoldBtcTerminalBridge.mq5 not found on server' });
      return;
    }
    const targetUrl = `${resolveOriginUrl(req)}/api/mt5/bridge/ingest`;
    const raw = fs.readFileSync(eaPath, 'utf8');
    const configured = raw.replace('http://localhost:3000/api/mt5/bridge/ingest', targetUrl);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="GoldBtcTerminalBridge.mq5"');
    res.send(configured);
  });

  // Catch-all for unmatched /api/* routes
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // --- Frontend Serving (Vite Dev Middleware or Production Static Dist) ---
  if (!IS_PRODUCTION) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  await new Promise<void>((resolve) => {
    httpServer.listen(PORT, HOST, () => {
      console.log(
        `[NodeBackend] Gold BTC Terminal listening on http://${HOST}:${PORT} (${IS_PRODUCTION ? 'production' : 'development'}, strategies=${BACKTEST_STRATEGY_DEFINITIONS.length})`
      );
      resolve();
    });
  });

  void runtime.start().catch((err) => {
    console.error('[NodeBackend] Market data runtime startup error:', err);
  });

  const shutdown = () => {
    console.log('[NodeBackend] Shutting down gracefully...');
    runtime.stop();
    io.close();
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrapServer().catch((err) => {
  console.error('[NodeBackend] Fatal startup error:', err);
  process.exit(1);
});
