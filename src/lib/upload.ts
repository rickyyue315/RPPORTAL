import type { Request } from 'express';

export function getUploadedFile(req: Request): Express.Multer.File | undefined {
  return (req as Request & { file?: Express.Multer.File }).file;
}

/**
 * 多檔上載（multer.fields）用：取指定欄名的那一個檔案。
 * 只有用 upload.fields(...) 的路由會填充 req.files，其餘路由維持 req.file。
 */
export function getUploadedFieldFile(req: Request, field: string): Express.Multer.File | undefined {
  const files = (req as Request & { files?: Record<string, Express.Multer.File[]> }).files;
  return files?.[field]?.[0];
}

export function validateUploadedXlsx(
  file: Express.Multer.File | undefined,
  maxBytes: number,
  extensionError: string,
): { status: number; message: string } | null {
  if (!file) return { status: 400, message: '請上載 Excel 檔案' };
  if (!/\.xlsx$/i.test(file.originalname)) return { status: 400, message: extensionError };
  if (file.size > maxBytes) return { status: 400, message: `檔案超過 ${maxBytes / 1024 / 1024}MB 限制` };
  return null;
}
