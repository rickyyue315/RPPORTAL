import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';

export const PUBLIC_WRITE_SUSPENDED_CODE = 'PUBLIC_WRITES_SUSPENDED';
export const PUBLIC_WRITE_SUSPENDED_MESSAGE = '此平台已暫停提交、修改及 Excel 一次過上載服務，謝謝。';

/**
 * Per-service public write scopes:
 * - `urgent`: Urgent Order（網頁提交／Excel 匯入／14:30 前修改）
 * - `sales`: 突發性銷售申報（網頁提交／Excel 匯入／修改）
 * - `return`: 行貨退貨報數（維持暫停）
 * - `default`: 其他公開寫入
 */
export type PublicWriteScope = 'default' | 'urgent' | 'sales' | 'return';

export type PublicWriteSuspensionSettings = Readonly<{
  enabled: boolean;
  suspendAt: string;
  urgentReopened: boolean;
  salesReopened: boolean;
}>;

export const publicWriteSuspensionSettings: PublicWriteSuspensionSettings = {
  enabled: config.publicWriteSuspensionEnabled,
  suspendAt: config.publicWriteSuspensionAt,
  urgentReopened: config.publicUrgentWritesReopened,
  salesReopened: config.publicSalesWritesReopened,
};

export function isPublicWriteSuspended(
  now: Date = new Date(),
  settings: PublicWriteSuspensionSettings = publicWriteSuspensionSettings,
): boolean {
  if (!settings.enabled) return false;
  const cutoff = Date.parse(settings.suspendAt);
  if (!Number.isFinite(cutoff)) {
    throw new Error('Invalid public write suspension time');
  }
  return now.getTime() >= cutoff;
}

/** Checks whether a specific public write scope is suspended. */
export function isPublicWriteSuspendedFor(
  scope: PublicWriteScope,
  now: Date = new Date(),
  settings: PublicWriteSuspensionSettings = publicWriteSuspensionSettings,
): boolean {
  if (scope === 'urgent' && settings.urgentReopened) return false;
  if (scope === 'sales' && settings.salesReopened) return false;
  return isPublicWriteSuspended(now, settings);
}

export function sendPublicWriteSuspended(res: Response): void {
  res
    .set('Cache-Control', 'no-store, private')
    .set('X-Public-Write-Suspended', '1')
    .status(503)
    .json({
      error: PUBLIC_WRITE_SUSPENDED_MESSAGE,
      code: PUBLIC_WRITE_SUSPENDED_CODE,
      suspended_at: publicWriteSuspensionSettings.suspendAt,
    });
}

function guardPublicWrites(scope: PublicWriteScope) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (!isPublicWriteSuspendedFor(scope)) {
      next();
      return;
    }
    sendPublicWriteSuspended(res);
  };
}

/** Blocks public writes independently of Urgent Order's daily 14:30 window. */
export const requirePublicWritesOpen = guardPublicWrites('default');

/** Urgent Order: reopened when PUBLIC_URGENT_WRITES_REOPENED=true (still subject to 14:30 cutoff). */
export const requireUrgentWritesOpen = guardPublicWrites('urgent');

/** 突發性銷售: reopened when PUBLIC_SALES_WRITES_REOPENED=true. */
export const requireSalesWritesOpen = guardPublicWrites('sales');

/** 行貨退貨: stays paused while platform suspension is active. */
export const requireReturnWritesOpen = guardPublicWrites('return');
