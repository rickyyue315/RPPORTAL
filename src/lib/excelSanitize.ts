/**
 * Neutralizes spreadsheet formula-injection payloads in untrusted text cells
 * while preserving benign international phone numbers (+852 1234 5678) and
 * standalone dash placeholders (-, --).
 */
export function sanitizeExcelCell(v: unknown): string {
  const s = String(v ?? '');
  if (!s) return s;
  if (/^\+[\d\s()-]+$/.test(s) || /^-+$/.test(s)) return s;
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}
