import { rateLimit } from 'express-rate-limit';
import type { Request } from 'express';
import { PostgresRateLimitStore } from './postgresRateLimitStore.js';

function createLimiter(name: string, windowMs: number, limit: number, message: string) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request): string => {
      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
      const routePath = typeof req.route?.path === 'string'
        ? `${req.baseUrl}${req.route.path}`
        : `${req.baseUrl}${req.path}`;
      return `${name}:${ip}:${req.method.toUpperCase()}:${routePath}`;
    },
    store: new PostgresRateLimitStore(windowMs),
    skip: () => process.env.NODE_ENV === 'test',
    message: { error: message },
  });
}

export const publicSubmitLimiter = createLimiter('publicSubmit', 15 * 60 * 1000, 50, '提交次數過多，請稍後再試');

export const publicLookupLimiter = createLimiter('publicLookup', 15 * 60 * 1000, 120, '查詢次數過多，請稍後再試');

export const excelImportLimiter = createLimiter('excelImport', 60 * 60 * 1000, 30, '匯入次數過多，請稍後再試');

export const adminLoginLimiter = createLimiter('adminLogin', 15 * 60 * 1000, 20, '登入嘗試次數過多，請稍後再試');

export const adminActionLimiter = createLimiter('adminAction', 15 * 60 * 1000, 200, '操作次數過多，請稍後再試');

export const excelExportLimiter = createLimiter('excelExport', 60 * 60 * 1000, 60, '匯出次數過多，請稍後再試');
