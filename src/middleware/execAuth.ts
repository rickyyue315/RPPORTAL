import type { NextFunction, Request, Response } from 'express';
import { SESSION_COOKIE, validateSession } from './auth.js';
import { PORTAL_SESSION_COOKIE } from './portalAuth.js';
import { validatePortalSession } from '../services/portalAuth.js';

export interface ExecActor {
  kind: 'exec' | 'admin';
  username: string;
  displayName: string;
  /** BUYER 字頭嘅 exec 帳號（例如 BUYER110）屬於 Buyer 檢視模式：預設顯示「零銷售店舖回覆」，不顯示管理層 GMROI 報表 */
  isBuyerView: boolean;
}

export function isBuyerExecUsername(username: string | null | undefined): boolean {
  return /^buyer/i.test((username ?? '').trim());
}

declare global {
  namespace Express {
    interface Request {
      execActor?: ExecActor;
    }
  }
}

/**
 * Allows either:
 *   1. An authenticated Portal user with role === 'exec' (management read-only), OR
 *   2. An authenticated Admin session (so Admin can preview /portal/exec.html directly).
 *
 * Store / Buyer / SCT / OM sessions are explicitly rejected with 403.
 */
export async function requireExecOrAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const portalToken = req.cookies?.[PORTAL_SESSION_COOKIE];
    if (portalToken) {
      const user = await validatePortalSession(portalToken);
      if (user) {
        if (user.role === 'exec') {
          req.portalUser = user;
          req.execActor = {
            kind: 'exec',
            username: user.username,
            displayName: user.display_name || user.username,
            isBuyerView: isBuyerExecUsername(user.username),
          };
          next();
          return;
        }
        // Non-exec portal user: check if they also hold a valid admin session before rejecting
        const adminTokenFallback = req.cookies?.[SESSION_COOKIE];
        if (adminTokenFallback) {
          const adminUser = await validateSession(adminTokenFallback);
          if (adminUser) {
            req.adminUsername = adminUser;
            req.execActor = { kind: 'admin', username: adminUser, displayName: `${adminUser}（Admin 預覽）`, isBuyerView: false };
            next();
            return;
          }
        }
        res.status(403).json({ error: '此版面只限管理層帳戶瀏覽' });
        return;
      }
    }

    const adminToken = req.cookies?.[SESSION_COOKIE];
    if (adminToken) {
      const adminUser = await validateSession(adminToken);
      if (adminUser) {
        req.adminUsername = adminUser;
        req.execActor = { kind: 'admin', username: adminUser, displayName: `${adminUser}（Admin 預覽）`, isBuyerView: false };
        next();
        return;
      }
    }

    res.status(401).json({ error: '請先以管理層帳號登入' });
  } catch (err) {
    next(err);
  }
}

/** 僅限非 BUYER 字頭之管理層帳號或 Admin 存取 S27 GMROI 報表 */
export function requireFullExecOrAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.execActor?.isBuyerView) {
    res.status(403).json({ error: '此 GMROI 報表僅限管理層查閱' });
    return;
  }
  next();
}
