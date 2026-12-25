import { Router, type Request, type Response } from 'express';
import os from 'node:os';
import path from 'node:path';
import { unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import multer from 'multer';
import { z } from 'zod';
import { requireAdmin } from '../middleware/auth.js';
import { asyncHandler, getClientIp, requireUuidParam } from '../middleware/helpers.js';
import { adminActionLimiter, excelImportLimiter } from '../middleware/rateLimits.js';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import { writeAuditEvent } from '../lib/audit.js';
import { getUploadedFile, validateUploadedXlsx } from '../lib/upload.js';
import { withHeavyExcelSlot } from '../lib/concurrency.js';
import { parseS27WorkbookFile, S27ParseError } from '../lib/s27Xlsx.js';
import { isValidIsoDate } from '../lib/validation.js';
import { deleteS27Batch, importS27Batch, listS27Batches } from '../services/s27Dashboard.js';
import { toHKString } from '../lib/time.js';
import {
  generateInitialPassword,
  hashPassword,
  issuePassword,
  normalizePortalUsername,
} from '../services/portalAuth.js';

export const adminS27Router = Router();

const s27Upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, _file, cb) => cb(null, `s27-${Date.now()}-${randomBytes(6).toString('hex')}.xlsx`),
  }),
  limits: {
    fileSize: config.s27MaxUploadBytes,
    files: 1,
    fields: 10,
    fieldSize: 16 * 1024,
  },
});

adminS27Router.use(requireAdmin);

adminS27Router.get(
  '/batches',
  asyncHandler(async (_req: Request, res: Response) => {
    const batches = await listS27Batches();
    res.json({
      batches,
      maxUploadMb: Math.round(config.s27MaxUploadBytes / 1024 / 1024),
      detailRetentionWeeks: config.s27DetailRetentionWeeks,
    });
  }),
);

adminS27Router.post(
  '/import',
  excelImportLimiter,
  s27Upload.single('file'),
  asyncHandler(async (req: Request, res: Response) => {
    const file = getUploadedFile(req);
    const err = validateUploadedXlsx(file, config.s27MaxUploadBytes, '請上載 .xlsx 格式的 S27 報表檔案');
    if (err || !file) {
      if (file?.path) await unlink(file.path).catch(() => undefined);
      res.status(err?.status ?? 400).json({ error: err?.message ?? '請上載 Excel 檔案' });
      return;
    }

    const rawOverrideDate = typeof req.body?.report_date === 'string' ? req.body.report_date.trim() : '';
    if (rawOverrideDate && !isValidIsoDate(rawOverrideDate)) {
      await unlink(file.path).catch(() => undefined);
      res.status(400).json({ error: '報表日期無效，格式應為 YYYY-MM-DD' });
      return;
    }
    const overrideDate = rawOverrideDate || null;

    const actor = req.adminUsername ?? 'admin';
    const ip = getClientIp(req);

    try {
      const { parsed, reportDate, result } = await withHeavyExcelSlot(async () => {
        const parsedWb = await parseS27WorkbookFile(file.path, file.originalname);
        const resolvedDate = overrideDate ?? parsedWb.reportDate;
        if (!resolvedDate) {
          return { parsed: parsedWb, reportDate: null, result: null };
        }
        if (!isValidIsoDate(resolvedDate)) {
          return { parsed: parsedWb, reportDate: resolvedDate, result: null };
        }
        const imported = await importS27Batch({
          parsed: parsedWb,
          reportDate: resolvedDate,
          sourceFilename: path.basename(file.originalname),
          uploadedBy: actor,
        });
        return { parsed: parsedWb, reportDate: resolvedDate, result: imported };
      });
      if (!reportDate) {
        res.status(400).json({
          error: '未能從報表「說明」頁或檔名自動識別基準日期，請手動指定報表日期（YYYY-MM-DD）後再試',
        });
        return;
      }
      if (!isValidIsoDate(reportDate) || !result) {
        res.status(400).json({
          error: `識別到的報表日期「${reportDate}」無效，請手動指定正確日期（YYYY-MM-DD）後再試`,
        });
        return;
      }
      void parsed;

      await writeAuditEvent({
        eventType: 's27_batch_imported',
        actorRole: 'admin',
        actor,
        ip,
        metadata: {
          batchId: result.batch.id,
          reportDate,
          replaced: result.replaced,
          skuCount: result.skuCount,
          filename: file.originalname,
        },
      });

      res.json(result);
    } catch (e) {
      if (e instanceof S27ParseError) {
        await writeAuditEvent({
          eventType: 's27_import_error',
          actorRole: 'admin',
          actor,
          ip,
          metadata: { filename: file.originalname, error: e.message },
        });
        res.status(400).json({ error: e.message });
        return;
      }
      console.error('[s27-import] unexpected error:', e);
      await writeAuditEvent({
        eventType: 's27_import_error',
        actorRole: 'admin',
        actor,
        ip,
        metadata: { filename: file.originalname, error: e instanceof Error ? e.message : String(e) },
      });
      throw e;
    } finally {
      await unlink(file.path).catch(() => undefined);
    }
  }),
);

adminS27Router.delete(
  '/batches/:id',
  adminActionLimiter,
  requireUuidParam('id'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id!;
    const deleted = await deleteS27Batch(id);
    if (!deleted) {
      res.status(404).json({ error: '找不到指定的 S27 批次' });
      return;
    }
    await writeAuditEvent({
      eventType: 's27_batch_deleted',
      actorRole: 'admin',
      actor: req.adminUsername ?? 'admin',
      ip: getClientIp(req),
      metadata: { batchId: id },
    });
    res.json({ ok: true });
  }),
);

adminS27Router.get(
  '/exec-accounts',
  asyncHandler(async (_req: Request, res: Response) => {
    const resDb = await query<{
      id: string;
      username: string;
      display_name: string;
      initial_password: string | null;
      active: boolean;
      created_at: Date | string;
      last_login_at: Date | string | null;
    }>(
      `SELECT u.id,
              u.username,
              u.display_name,
              u.initial_password,
              u.active,
              u.created_at,
              (SELECT max(a.attempted_at)
                 FROM portal_login_attempts a
                WHERE a.username = u.username AND a.success = true) AS last_login_at
         FROM portal_users u
        WHERE u.role = 'exec'
        ORDER BY u.created_at ASC`,
    );
    // timestamptz 直接回傳會被 JSON 序列化成 UTC（Z 尾），前端只做字串切割就會顯示 UTC。
    // 統一在後端轉香港時間字串，與其他 admin 端點（toHKString）一致。
    const accounts = resDb.rows.map((row) => ({
      ...row,
      created_at: toHKString(row.created_at),
      last_login_at: row.last_login_at ? toHKString(row.last_login_at) : null,
    }));
    res.json({ accounts });
  }),
);

const createExecSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2, '帳號至少 2 個字元')
    .max(40, '帳號不可超過 40 個字元')
    .regex(/^[A-Za-z0-9._-]+$/, '帳號只可使用英文字母、數字及 . _ -'),
  display_name: z.string().trim().min(1, '請輸入顯示名稱').max(80),
});

adminS27Router.post(
  '/exec-accounts',
  adminActionLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = createExecSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? '輸入格式不正確' });
      return;
    }
    const username = normalizePortalUsername(parsed.data.username);
    const displayName = parsed.data.display_name;
    const actor = req.adminUsername ?? 'admin';

    const dup = await query<{ id: string }>('SELECT id FROM portal_users WHERE username = $1', [username]);
    if (dup.rows.length > 0) {
      res.status(409).json({ error: `帳號 ${username} 已被使用，請改用其他帳號名稱` });
      return;
    }

    const password = generateInitialPassword();
    const passwordHash = await hashPassword(password);
    let ins: { rows: Array<{ id: string; username: string; display_name: string; active: boolean; created_at: string }> };
    try {
      ins = await query<{ id: string; username: string; display_name: string; active: boolean; created_at: string }>(
        `INSERT INTO portal_users
           (username, display_name, role, site_code, password_hash, initial_password, must_change_password, active, created_by, password_issued_at)
         VALUES ($1, $2, 'exec', NULL, $3, $4, false, true, $5, now())
         RETURNING id, username, display_name, active, created_at`,
        [username, displayName, passwordHash, password, actor],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        res.status(409).json({ error: `帳號 ${username} 已被使用，請改用其他帳號名稱` });
        return;
      }
      throw err;
    }

    await writeAuditEvent({
      eventType: 's27_exec_account_created',
      actorRole: 'admin',
      actor,
      ip: getClientIp(req),
      metadata: { username, displayName },
    });

    const created = ins.rows[0]!;
    res.status(201).json({
      account: {
        ...created,
        created_at: toHKString(created.created_at),
        initial_password: password,
        last_login_at: null,
      },
    });
  }),
);

adminS27Router.post(
  '/exec-accounts/:id/reset-password',
  adminActionLimiter,
  requireUuidParam('id'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id!;
    const found = await query<{ id: string; username: string }>(
      `SELECT id, username FROM portal_users WHERE id = $1 AND role = 'exec'`,
      [id],
    );
    if (found.rows.length === 0) {
      res.status(404).json({ error: '找不到指定的管理層帳號' });
      return;
    }
    const password = generateInitialPassword();
    await issuePassword(id, password);
    await writeAuditEvent({
      eventType: 'portal_password_reset',
      actorRole: 'admin',
      actor: req.adminUsername ?? 'admin',
      ip: getClientIp(req),
      metadata: { username: found.rows[0]!.username, role: 'exec' },
    });
    res.json({ ok: true, initial_password: password });
  }),
);

adminS27Router.patch(
  '/exec-accounts/:id/active',
  adminActionLimiter,
  requireUuidParam('id'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id!;
    const parsedActive = z.object({ active: z.boolean() }).safeParse(req.body);
    if (!parsedActive.success) {
      res.status(400).json({ error: 'active 必須為布林值' });
      return;
    }
    const active = parsedActive.data.active;
    const updated = await query<{ id: string; username: string }>(
      `UPDATE portal_users SET active = $2, updated_at = now()
        WHERE id = $1 AND role = 'exec'
       RETURNING id, username`,
      [id, active],
    );
    if (updated.rows.length === 0) {
      res.status(404).json({ error: '找不到指定的管理層帳號' });
      return;
    }
    if (!active) {
      await query('DELETE FROM portal_sessions WHERE user_id = $1', [id]);
    }
    await writeAuditEvent({
      eventType: 'portal_user_updated',
      actorRole: 'admin',
      actor: req.adminUsername ?? 'admin',
      ip: getClientIp(req),
      metadata: { username: updated.rows[0]!.username, role: 'exec', active },
    });
    res.json({ ok: true, active });
  }),
);
