import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler, getClientIp } from '../middleware/helpers.js';
import { adminLoginLimiter, excelExportLimiter } from '../middleware/rateLimits.js';
import { PORTAL_SESSION_COOKIE } from '../middleware/portalAuth.js';
import { requireExecOrAdmin } from '../middleware/execAuth.js';
import { config } from '../config.js';
import { writeAuditEvent } from '../lib/audit.js';
import {
  createPortalSessionGuarded,
  destroyPortalSession,
  findPortalUserForLogin,
  getPortalLoginLock,
  normalizePortalUsername,
  recordLoginAttempt,
  resolveAuthMode,
  verifyPassword,
} from '../services/portalAuth.js';
import {
  exportS27SkusForCsv,
  getS27GmroiAttribution,
  getS27Overview,
  queryS27Skus,
} from '../services/s27Dashboard.js';
import { getShopStockSummary, getShopStockWeek } from '../services/shopStock.js';
import { buildS27SkuExcelBuffer } from '../lib/s27Export.js';

export const execRouter = Router();

const execLoginSchema = z.object({
  username: z.string().trim().min(1).max(60),
  password: z.string().min(1).max(200),
});

execRouter.post(
  '/login',
  adminLoginLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = execLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: '請輸入帳號及密碼' });
      return;
    }

    const ip = getClientIp(req);
    const username = normalizePortalUsername(parsed.data.username);
    const password = parsed.data.password.trim();

    const lock = await getPortalLoginLock(username, ip);
    if (lock.locked) {
      res.status(429).json({
        error: `登入失敗次數過多，請於 ${lock.retryAfterMinutes} 分鐘後再試`,
      });
      return;
    }

    const user = await findPortalUserForLogin(username);
    if (!user || user.role !== 'exec' || !user.active) {
      await recordLoginAttempt(username, ip, false);
      res.status(401).json({ error: '帳號或密碼不正確' });
      return;
    }

    const mode = resolveAuthMode(user);
    if (mode !== 'per_user') {
      await recordLoginAttempt(username, ip, false);
      res.status(401).json({ error: '此管理層帳號尚未發放個人密碼，請聯絡管理員' });
      return;
    }

    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      await recordLoginAttempt(username, ip, false);
      res.status(401).json({ error: '帳號或密碼不正確' });
      return;
    }

    const session = await createPortalSessionGuarded(user.id, user.password_hash, 'per_user');
    if (!session) {
      res.status(409).json({ error: '帳號密碼剛被重設，請重新輸入最新密碼登入' });
      return;
    }

    await recordLoginAttempt(username, ip, true);
    await writeAuditEvent({
      eventType: 'portal_login',
      actorRole: 'exec',
      actor: user.username,
      ip,
    });

    res.cookie(PORTAL_SESSION_COOKIE, session.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.env === 'production',
      expires: session.expiresAt,
      path: '/',
    });

    res.json({
      actor: {
        kind: 'exec',
        username: user.username,
        displayName: user.display_name || user.username,
      },
    });
  }),
);

execRouter.post(
  '/logout',
  asyncHandler(async (req: Request, res: Response) => {
    const token = req.cookies?.[PORTAL_SESSION_COOKIE];
    if (token) {
      await destroyPortalSession(token);
    }
    res.clearCookie(PORTAL_SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  }),
);

execRouter.get(
  '/me',
  requireExecOrAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ actor: req.execActor });
  }),
);

execRouter.get(
  '/s27/overview',
  requireExecOrAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const dateParam = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
      ? req.query.date
      : undefined;
    const data = await getS27Overview(dateParam);
    res.json(data);
  }),
);

execRouter.get(
  '/s27/gmroi-attribution',
  requireExecOrAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query;
    const fromDate = typeof q.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? q.from : undefined;
    const toDate = typeof q.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.to) ? q.to : undefined;
    const limit = typeof q.limit === 'string' && /^\d+$/.test(q.limit) ? Number(q.limit) : undefined;
    const data = await getS27GmroiAttribution({
      fromDate,
      toDate,
      mch1: typeof q.mch1 === 'string' ? q.mch1 : undefined,
      buyer: typeof q.buyer === 'string' ? q.buyer : undefined,
      adjSst: typeof q.adjSst === 'string' ? q.adjSst : undefined,
      q: typeof q.q === 'string' ? q.q : undefined,
      limit,
    });
    res.json(data);
  }),
);

execRouter.get(
  '/s27/skus',
  requireExecOrAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query;
    const reportDate = typeof q.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.date)
      ? q.date
      : undefined;
    const result = await queryS27Skus({
      reportDate,
      q: typeof q.q === 'string' ? q.q : undefined,
      mch1: typeof q.mch1 === 'string' ? q.mch1 : undefined,
      buyer: typeof q.buyer === 'string' ? q.buyer : undefined,
      adjSst: typeof q.adjSst === 'string' ? q.adjSst : undefined,
      probLevel: typeof q.probLevel === 'string' ? q.probLevel : undefined,
      quadrant: typeof q.quadrant === 'string' ? q.quadrant : undefined,
      tier: typeof q.tier === 'string' ? q.tier : undefined,
      alert: typeof q.alert === 'string' ? q.alert : undefined,
      isPl: typeof q.isPl === 'string' ? q.isPl : undefined,
      sort: typeof q.sort === 'string' ? q.sort : undefined,
      page: typeof q.page === 'string' ? Number(q.page) : 1,
      pageSize: typeof q.pageSize === 'string' ? Number(q.pageSize) : 50,
    });
    res.json(result);
  }),
);

execRouter.get(
  '/s27/skus/export',
  requireExecOrAdmin,
  excelExportLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query;
    const reportDate = typeof q.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.date)
      ? q.date
      : undefined;
    const { reportDate: actualDate, rows } = await exportS27SkusForCsv({
      reportDate,
      q: typeof q.q === 'string' ? q.q : undefined,
      mch1: typeof q.mch1 === 'string' ? q.mch1 : undefined,
      buyer: typeof q.buyer === 'string' ? q.buyer : undefined,
      adjSst: typeof q.adjSst === 'string' ? q.adjSst : undefined,
      probLevel: typeof q.probLevel === 'string' ? q.probLevel : undefined,
      quadrant: typeof q.quadrant === 'string' ? q.quadrant : undefined,
      tier: typeof q.tier === 'string' ? q.tier : undefined,
      alert: typeof q.alert === 'string' ? q.alert : undefined,
      isPl: typeof q.isPl === 'string' ? q.isPl : undefined,
      sort: typeof q.sort === 'string' ? q.sort : undefined,
    });

    const actor = req.execActor!;
    const actorRole = actor.kind === 'admin' ? 'admin' : 'exec';
    const ip = getClientIp(req);
    const exportedAt = new Date();
    await writeAuditEvent({
      eventType: 's27_exec_export',
      actorRole,
      actor: actor.username,
      ip,
      metadata: {
        reportDate: actualDate,
        rowCount: rows.length,
        format: 'xlsx',
        displayName: actor.displayName,
      },
    });

    // 水印直接印上匯出人／時間／IP，令外流的檔案可追溯到具體帳戶。
    const buffer = await buildS27SkuExcelBuffer(actualDate, rows, {
      actor: actor.username,
      displayName: actor.displayName,
      role: actorRole,
      ip,
      exportedAt,
    });
    const fname = `S27_SKU_Export_${actualDate ?? 'latest'}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.send(buffer);
  }),
);

/* ==================== I14 存貨 Dashboard（管理層唯讀） ==================== */

execRouter.get(
  '/stock/summary',
  requireExecOrAdmin,
  asyncHandler(async (_req: Request, res: Response) => {
    const summary = await getShopStockSummary();
    res.json({ ok: true, ...summary });
  }),
);

execRouter.get(
  '/stock/weeks/:reportDate',
  requireExecOrAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const reportDate = String(req.params.reportDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
      res.status(400).json({ error: '報表日期格式應為 YYYY-MM-DD' });
      return;
    }
    const week = await getShopStockWeek(reportDate);
    if (!week) {
      res.status(404).json({ error: '找不到該期存貨報表' });
      return;
    }
    res.json({ ok: true, ...week });
  }),
);
