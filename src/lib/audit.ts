import { query } from '../db/pool.js';

export type AuditEventType =
  | 'login_success'
  | 'login_failure'
  | 'login_locked'
  | 'logout'
  | 'submission_created'
  | 'submission_queried'
  | 'submission_modified'
  | 'application_no_recovered'
  | 'admin_modified'
  | 'excel_import'
  | 'excel_import_error'
  | 'excel_import_duplicate_rejected'
  | 'export_created'
  | 'export_download'
  | 'export_preview'
  | 'export_error'
  | 'export_locked'
  | 'store_master_updated'
  | 'store_master_synced'
  | 'ip_cleanup'
  | 'portal_login'
  | 'portal_logout'
  | 'portal_password_changed'
  | 'portal_submission_created'
  | 'portal_review_remark'
  | 'portal_review_decision'
  | 'portal_user_created'
  | 'portal_user_updated'
  | 'portal_user_deleted'
  | 'portal_password_reset'
  | 'portal_password_bulk_generated'
  | 'portal_password_export'
  | 'portal_password_notified'
  | 'store_accounts_synced'
  | 'sku_master_updated'
  | 'store_routes_updated'
  | 'urgent_limits_updated'
  | 'rejection_reason_updated'
  | 'workflow_override'
  | 'buyer_auto_approved'
  | 'zero_sales_import_error'
  | 'zero_sales_sku_summary_imported'
  | 'zero_sales_sku_summary_import_error'
  | 'zero_sales_batch_created'
  | 'zero_sales_batch_closed'
  | 'zero_sales_batch_reopened'
  | 'zero_sales_reply_required_changed'
  | 'zero_sales_auto_filled'
  | 'zero_sales_reason_updated'
  | 'zero_sales_export'
  | 'zero_sales_store_export'
  | 'zero_sales_repeat_sku_export'
  | 'zero_sales_repeat_detail_export'
  | 'zero_sales_buyer_followup_export'
  | 'zero_sales_no_reply_store_export'
  | 'zero_sales_exec_reply_export'
  | 'zero_sales_replied'
  | 'zero_sales_reply_edited'
  | 'zero_sales_reply_entered'
  | 'zero_sales_deleted'
  | 'shop_stock_batch_created'
  | 'shop_stock_batch_updated'
  | 'shop_stock_batch_deleted'
  | 'shop_stock_trend_export'
  | 'shop_stock_detail_export'
  | 'shop_stock_mtd_export'
  | 'shop_stock_monthly_export'
  | 'shop_stock_rf_export'
  | 'shop_stock_store_export'
  | 'shop_stock_import_error'
  | 'zero_sales_90d_saved'
  | 'zero_sales_90d_deleted'
  | 'zero_sales_90d_export'
  | 'designated_sku_import_error'
  | 'designated_sku_batch_created'
  | 'designated_sku_batch_closed'
  | 'designated_sku_batch_reopened'
  | 'designated_sku_batch_deleted'
  | 'designated_sku_item_deleted'
  | 'designated_sku_export'
  | 'designated_sku_replied'
  | 'designated_sku_reply_admin_edited'
  | 'designated_sku_batch_updated'
  | 'designated_sku_reply_fields_updated'
  | 'designated_sku_item_added'
  | 'designated_sku_item_updated'
  | 's27_batch_imported'
  | 's27_batch_deleted'
  | 's27_import_error'
  | 's27_exec_export'
  | 's27_exec_account_created'
  | 'om_zero_sales_reply'
  | 'om_designated_sku_reply'
  | 'backup_downloaded'
  | 'portal_notice_created'
  | 'portal_notice_updated'
  | 'portal_notice_deleted'
  | 'portal_notice_republished';

interface AuditInput {
  eventType: AuditEventType;
  actorRole?: 'applicant' | 'admin' | 'store' | 'buyer' | 'sct' | 'om' | 'exec';
  actor?: string;
  submissionId?: string;
  applicationNo?: string;
  ip?: string;
  metadata?: Record<string, unknown>;
}

export async function writeAuditEvent(input: AuditInput): Promise<void> {
  try {
    await query(
      `INSERT INTO audit_events (event_type, actor_role, actor, submission_id, application_no, ip, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.eventType,
        input.actorRole ?? null,
        input.actor ?? null,
        input.submissionId ?? null,
        input.applicationNo ?? null,
        input.ip ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
      ],
    );
  } catch (err) {
    // Audit must never break the main flow.
    console.error('[audit] failed to write event', err);
  }
}
