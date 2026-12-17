// Direct attachment upload for the Send page: the file travels inside the unified-send
// request as base64 (file.source "upload"), so the practical ceiling is the server's
// per-request body limit (25 MB by default) — base64 inflates bytes by ~33%, hence a
// 16 MB file cap here. The backend separately enforces MEDIA_DOWNLOAD_MAX_BYTES.

export const ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;

export const ATTACHMENT_ACCEPT = 'image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip';

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  opus: 'audio/opus',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
};

export type AttachmentValidationError = 'empty' | 'tooLarge' | 'unsupportedType';

/** MIME type for the upload: the browser-reported type, else derived from the extension. */
export function attachmentMimetype(file: { name: string; type: string }): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
}

export function validateAttachmentFile(file: {
  name: string;
  type: string;
  size: number;
}): AttachmentValidationError | null {
  if (file.size === 0) return 'empty';
  if (file.size > ATTACHMENT_MAX_BYTES) return 'tooLarge';
  const mimetype = attachmentMimetype(file);
  const supported =
    mimetype.startsWith('image/') ||
    mimetype.startsWith('video/') ||
    mimetype.startsWith('audio/') ||
    Object.values(MIME_BY_EXTENSION).includes(mimetype);
  return supported ? null : 'unsupportedType';
}

/** Read a File as plain base64 (no data: URI prefix) for the unified-send payload. */
export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the selected file'));
    reader.readAsDataURL(file);
  });
}
