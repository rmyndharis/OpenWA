import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTACHMENT_MAX_BYTES, attachmentMimetype, validateAttachmentFile } from './attachmentUpload.ts';

test('accepts image, video, audio, pdf and document uploads within the cap', () => {
  assert.equal(validateAttachmentFile({ name: 'foto.jpg', type: 'image/jpeg', size: 1024 }), null);
  assert.equal(validateAttachmentFile({ name: 'clip.mp4', type: 'video/mp4', size: 1024 }), null);
  assert.equal(validateAttachmentFile({ name: 'suara.mp3', type: 'audio/mpeg', size: 1024 }), null);
  assert.equal(validateAttachmentFile({ name: 'invoice.pdf', type: 'application/pdf', size: 1024 }), null);
  assert.equal(validateAttachmentFile({ name: 'laporan.xlsx', type: '', size: 1024 }), null);
});

test('rejects empty, oversized and unsupported files', () => {
  assert.equal(validateAttachmentFile({ name: 'foto.jpg', type: 'image/jpeg', size: 0 }), 'empty');
  assert.equal(
    validateAttachmentFile({ name: 'foto.jpg', type: 'image/jpeg', size: ATTACHMENT_MAX_BYTES + 1 }),
    'tooLarge',
  );
  assert.equal(
    validateAttachmentFile({ name: 'program.exe', type: 'application/x-msdownload', size: 1024 }),
    'unsupportedType',
  );
});

test('derives the mimetype from the extension when the browser reports none', () => {
  assert.equal(attachmentMimetype({ name: 'invoice.PDF', type: '' }), 'application/pdf');
  assert.equal(attachmentMimetype({ name: 'foto.png', type: 'image/png' }), 'image/png');
  assert.equal(attachmentMimetype({ name: 'arsip', type: '' }), 'application/octet-stream');
});
