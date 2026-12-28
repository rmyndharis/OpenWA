import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Loader2, X } from 'lucide-react';
import { contactApi, sessionApi } from '../../services/api';
import { useDeniedPermissions, useRole } from '../../hooks/useRole';
import { useToast } from '../../hooks/useToast';
import { Modal } from '../Modal';
import { MEDIA_UPLOAD_MAX_BYTES } from '../../utils/mediaUpload';
import { captionLength } from '../../utils/bulkMedia';
import { matches } from '../../utils/chatFilters';
import { isComposingKey } from '../../utils/composition';
import { isUncertainSendOutcome, mintIdempotencyKey, shouldRetainRetryKey } from '../../utils/composerSend';
import { normalizePhoneDigits, normalizePhoneText } from '../../utils/phone';
import { statusFontsFor } from '../../utils/statusFonts';

// Mirrors @ArrayMaxSize(256) on the send-status DTOs; the picker caps selection client-side so the
// user cannot build a list the backend is guaranteed to reject.
const STATUS_RECIPIENTS_MAX = 256;

// Matches the backend status recipient pattern: neutral @c.us (5-20 digits, not starting with 0 or 10)
// or @lid. Baileys converts @c.us to @s.whatsapp.net server-side, so pasted @s.whatsapp.net JIDs are
// normalized to @c.us to satisfy API validation and deduplicate cleanly.
const STATUS_PHONE_DIGITS_PATTERN = /^(?!10)[1-9]\d{4,19}$/;
const STATUS_LID_PATTERN = /^(\d+)@lid$/i;
const STATUS_JID_PATTERN = /^([1-9]\d{4,19})@(?:c\.us|s\.whatsapp\.net)$/i;

function normalizeManualRecipient(raw: string): string | null {
  const trimmed = normalizePhoneText(raw).trim();
  if (!trimmed) return null;
  const lidMatch = STATUS_LID_PATTERN.exec(trimmed);
  if (lidMatch) return `${lidMatch[1]}@lid`;
  const jidMatch = STATUS_JID_PATTERN.exec(trimmed);
  if (jidMatch) {
    return STATUS_PHONE_DIGITS_PATTERN.test(jidMatch[1]) ? `${jidMatch[1]}@c.us` : null;
  }
  if (trimmed.includes('@') || /[a-z]/i.test(trimmed)) return null;
  if (!/^[\s(]*\+?[\d\s().-]+$/.test(trimmed)) return null;
  const rawDigits = trimmed.replace(/\D/g, '');
  if (!rawDigits.startsWith('00') && !trimmed.startsWith('+') && rawDigits.startsWith('0')) return null;
  const digits = normalizePhoneDigits(rawDigits);
  return STATUS_PHONE_DIGITS_PATTERN.test(digits) ? `${digits}@c.us` : null;
}

interface Props {
  sessionId: string;
  onClose: () => void;
  onPosted: () => void;
}

function StatusComposeModal({ sessionId, onClose, onPosted }: Props) {
  const { t } = useTranslation();
  const { success: showSuccessToast, error: showErrorToast, warning: showWarningToast } = useToast();
  // From the sign-in validate response: GET /infra/engines/current is admin-only, and operators post too.
  const { engineType } = useRole();
  const canReadContacts = !useDeniedPermissions().includes('contacts:read');

  // Baileys targets a status post to an explicit allow-list (statusJidList); whatsapp-web.js has no
  // per-recipient concept and broadcasts to the account's status-privacy audience instead, so the
  // recipient picker is Baileys-only.
  const isBaileysEngine = engineType === 'baileys';

  const [composeType, setComposeType] = useState<'text' | 'image'>('text');
  const [composeText, setComposeText] = useState<string>('');
  const [composeBgColor, setComposeBgColor] = useState<string>('');
  const [composeFont, setComposeFont] = useState<string>('');
  const [composeImageUrl, setComposeImageUrl] = useState<string>('');
  const [composeImageBase64, setComposeImageBase64] = useState<string | null>(null);
  const [composeCaption, setComposeCaption] = useState<string>('');
  const [composeRecipients, setComposeRecipients] = useState<string[]>([]);
  const [composeRecipientSearch, setComposeRecipientSearch] = useState<string>('');
  const [manualRecipientInput, setManualRecipientInput] = useState<string>('');
  const [manualRecipientError, setManualRecipientError] = useState<string | null>(null);
  const [composePosting, setComposePosting] = useState<boolean>(false);
  const composePostingRef = useRef(false);
  const retryKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const composeFileInputRef = useRef<HTMLInputElement | null>(null);
  // Monotonic token invalidating an in-flight FileReader: picking a file reads asynchronously, and
  // a URL edit (or form reset) before `onload` fires must win over the late-arriving file bytes.
  const composeImageReadSeq = useRef(0);

  // Unmounting the modal with a read still in flight: invalidate the reader so its late
  // onload handler drops the bytes instead of setting state on a dead component.
  useEffect(() => {
    return () => {
      composeImageReadSeq.current += 1;
    };
  }, []);

  // Sourced only while the modal is actually open on Baileys — no reason to fetch the full contact
  // list on wwjs (no picker) or before the user has opened compose. The page only mounts this
  // component while the modal is open, so being mounted implies "open".
  const composeContactsQuery = useQuery({
    queryKey: ['status-compose-contacts', sessionId],
    queryFn: () => contactApi.list(sessionId!),
    enabled: isBaileysEngine && Boolean(sessionId) && canReadContacts,
    // contactApi.list already retried a throttled page; another attempt would walk every page again.
    retry: false,
  });
  const composeContacts = composeContactsQuery.data ?? [];
  const filteredComposeContacts = composeContacts.filter(c =>
    // Match against every identity field — a named contact must still be findable by number/JID.
    matches(composeRecipientSearch, c.name, c.pushName, c.number, c.id),
  );

  const resetComposeForm = useCallback(() => {
    composeImageReadSeq.current += 1;
    retryKeyRef.current = null;
    setComposeType('text');
    setComposeText('');
    setComposeBgColor('');
    setComposeFont('');
    setComposeImageUrl('');
    setComposeImageBase64(null);
    setComposeCaption('');
    setComposeRecipients([]);
    setComposeRecipientSearch('');
    setManualRecipientInput('');
    setManualRecipientError(null);
    if (composeFileInputRef.current) composeFileInputRef.current.value = '';
  }, []);

  const closeComposeModal = useCallback(() => {
    onClose();
    resetComposeForm();
  }, [onClose, resetComposeForm]);

  const toggleComposeRecipient = (id: string) => {
    setComposeRecipients(prev =>
      prev.includes(id) ? prev.filter(r => r !== id) : prev.length >= STATUS_RECIPIENTS_MAX ? prev : [...prev, id],
    );
  };

  const addManualRecipients = () => {
    const tokens = manualRecipientInput
      .split(/[,;\n]+/)
      .map(part => part.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;
    const normalized: string[] = [];
    for (const token of tokens) {
      const recipient = normalizeManualRecipient(token);
      if (!recipient) {
        setManualRecipientError(t('chats.status.invalidRecipient'));
        return;
      }
      if (!normalized.includes(recipient)) normalized.push(recipient);
    }
    setComposeRecipients(prev => {
      const next = [...prev];
      for (const id of normalized) {
        if (next.length >= STATUS_RECIPIENTS_MAX) break;
        if (!next.includes(id)) next.push(id);
      }
      return next;
    });
    setManualRecipientInput('');
    setManualRecipientError(null);
  };

  const handleComposeImageUrlChange = (value: string) => {
    composeImageReadSeq.current += 1;
    setComposeImageUrl(value);
    if (value) {
      setComposeImageBase64(null);
      if (composeFileInputRef.current) composeFileInputRef.current.value = '';
    }
  };

  const handleComposeImageFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // Posted as base64 JSON, so an oversized image would only be refused after the whole inflated
    // body went up. Rejected before it is read; an image URL stays in its own field, but an earlier pick
    // is dropped (and a read of it cancelled), since the cleared input no longer shows it.
    if (file.size > MEDIA_UPLOAD_MAX_BYTES) {
      showErrorToast(t('chats.errors.fileTooLarge'));
      composeImageReadSeq.current += 1;
      setComposeImageBase64(null);
      e.target.value = '';
      return;
    }
    // The input already shows the new file, so the earlier pick must not stay postable while it is read.
    setComposeImageUrl('');
    setComposeImageBase64(null);
    const myRead = ++composeImageReadSeq.current;
    const reader = new FileReader();
    reader.onload = event => {
      // A URL edit or form reset since the read started supersedes these bytes — drop them.
      if (composeImageReadSeq.current !== myRead) return;
      // The backend's stripBase64DataUri unwraps a `data:...;base64,` prefix, so passing the raw
      // data URL through as `base64` is safe — no need to slice it ourselves.
      setComposeImageBase64(event.target?.result as string);
    };
    reader.onerror = () => {
      if (composeImageReadSeq.current !== myRead) return;
      setComposeImageBase64(null);
      if (composeFileInputRef.current) composeFileInputRef.current.value = '';
      showErrorToast(t('common.errorGeneric'));
    };
    reader.readAsDataURL(file);
  };

  const composeTextLength = captionLength(composeText.trim());
  const composeCaptionLength = captionLength(composeCaption.trim());
  const composeCanSubmit =
    Boolean(sessionId) &&
    !composePosting &&
    // The engine type decides whether recipients are required (Baileys) or omitted (wwjs) — while
    // it's still unknown, a Baileys submit would go out with no recipients and 400.
    Boolean(engineType) &&
    (composeType === 'text' ? composeText.trim().length > 0 : Boolean(composeImageBase64 || composeImageUrl.trim())) &&
    // Bounded here rather than by a native maxLength, which counts UTF-16 units and would cut pasted
    // emoji the gateway accepts: it counts an astral character as one.
    (composeType === 'text' ? composeTextLength <= 4096 : composeCaptionLength <= 1024) &&
    (!isBaileysEngine || composeRecipients.length > 0);

  const handleComposeSubmit = async () => {
    if (!sessionId || !composeCanSubmit || composePostingRef.current) return;
    composePostingRef.current = true;
    setComposePosting(true);
    // whatsapp-web.js cannot limit a status to a list and refuses a request that names one, so none
    // is sent there. Only the Baileys engine takes the list, and requires it.
    const recipients = isBaileysEngine ? composeRecipients : undefined;
    const textBody = composeText.trim();
    const bgColor = composeBgColor || undefined;
    const font = composeFont === '' ? undefined : Number(composeFont);
    const image = composeImageBase64
      ? { base64: composeImageBase64, mimetype: /^data:(image\/[^;,]+)/.exec(composeImageBase64)?.[1] }
      : { url: composeImageUrl.trim() };
    const caption = composeCaption.trim() || undefined;
    const fingerprint = JSON.stringify(
      composeType === 'text'
        ? [sessionId, 'text', recipients, textBody, bgColor, font]
        : [sessionId, 'image', recipients, image, caption],
    );
    const savedRetry = retryKeyRef.current;
    const idempotencyKey = savedRetry && savedRetry.fingerprint === fingerprint ? savedRetry.key : mintIdempotencyKey();
    retryKeyRef.current = null;
    try {
      if (composeType === 'text') {
        await sessionApi.postTextStatus(
          sessionId,
          textBody,
          recipients,
          {
            backgroundColor: bgColor,
            font,
          },
          idempotencyKey,
        );
      } else {
        await sessionApi.postImageStatus(sessionId, image, recipients, caption, idempotencyKey);
      }
      showSuccessToast(t('chats.status.posted'));
      closeComposeModal();
      onPosted();
    } catch (err) {
      if (shouldRetainRetryKey(err)) {
        retryKeyRef.current = { fingerprint, key: idempotencyKey };
      }
      if (isUncertainSendOutcome(err)) {
        showWarningToast(t('chats.status.postUncertain'));
      } else {
        showErrorToast(t('chats.status.postFailed'), err instanceof Error ? err.message : undefined);
      }
    } finally {
      composePostingRef.current = false;
      setComposePosting(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => !composePostingRef.current && !composePosting && closeComposeModal()}
      hideCloseButton={composePosting}
      title={t('chats.status.compose')}
      closeLabel={t('common.close')}
      className="status-compose-modal"
      footer={
        <>
          <button
            className="btn-secondary"
            onClick={() => !composePostingRef.current && !composePosting && closeComposeModal()}
            disabled={composePosting}
          >
            {t('common.cancel')}
          </button>
          <button className="btn-primary" onClick={handleComposeSubmit} disabled={!composeCanSubmit}>
            {composePosting ? <Loader2 className="animate-spin" size={16} /> : t('chats.status.post')}
          </button>
        </>
      }
    >
      <div className="compose-type-toggle">
        <button
          type="button"
          className={composeType === 'text' ? 'active' : ''}
          aria-pressed={composeType === 'text'}
          onClick={() => setComposeType('text')}
        >
          {t('chats.status.composeText')}
        </button>
        <button
          type="button"
          className={composeType === 'image' ? 'active' : ''}
          aria-pressed={composeType === 'image'}
          onClick={() => setComposeType('image')}
        >
          {t('chats.status.composeImage')}
        </button>
      </div>

      {composeType === 'text' ? (
        <>
          <div className="compose-field">
            <label htmlFor="scm-1">{t('chats.status.composeText')}</label>
            <textarea
              id="scm-1"
              value={composeText}
              onChange={e => setComposeText(e.target.value)}
              placeholder={t('chats.status.composeText')}
            />
            {/* Kept mounted, unstyled while empty: a live region inserted with its text is often not announced. */}
            <span className={composeTextLength > 4096 ? 'input-hint' : undefined} role="status">
              {composeTextLength > 4096 ? t('common.fieldTooLong', { max: 4096, count: composeTextLength }) : ''}
            </span>
          </div>
          <div className="compose-row">
            <div className="compose-field">
              <label htmlFor="scm-2">{t('chats.status.backgroundColor')}</label>
              <input
                id="scm-2"
                type="color"
                value={composeBgColor || '#000000'}
                onChange={e => setComposeBgColor(e.target.value)}
              />
            </div>
            <div className="compose-field">
              <label htmlFor="scm-3">{t('chats.status.font')}</label>
              <select id="scm-3" value={composeFont} onChange={e => setComposeFont(e.target.value)}>
                <option value="">{t('chats.status.fontDefault')}</option>
                {/* The WhatsApp status font enum; 3 to 5 don't exist on the wire and the backend rejects them. */}
                {statusFontsFor(engineType).map(f => (
                  <option key={f.id} value={f.id}>
                    {t(f.labelKey)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="compose-field">
            <label htmlFor="scm-4">{t('chats.status.composeImage')}</label>
            <input
              id="scm-4"
              type="url"
              placeholder="https://example.com/image.jpg"
              value={composeImageUrl}
              onChange={e => handleComposeImageUrlChange(e.target.value)}
            />
          </div>
          <p className="compose-image-or">{t('chats.status.orLabel')}</p>
          <div className="compose-field">
            <input
              type="file"
              accept="image/*"
              aria-label={t('chats.status.imageFile')}
              ref={composeFileInputRef}
              onChange={handleComposeImageFile}
            />
          </div>
          <div className="compose-field">
            <label htmlFor="scm-5">{t('chats.status.caption')}</label>
            <input
              id="scm-5"
              type="text"
              placeholder={t('chats.captionPlaceholder')}
              value={composeCaption}
              onChange={e => setComposeCaption(e.target.value)}
            />
            <span className={composeCaptionLength > 1024 ? 'input-hint' : undefined} role="status">
              {composeCaptionLength > 1024 ? t('common.fieldTooLong', { max: 1024, count: composeCaptionLength }) : ''}
            </span>
          </div>
        </>
      )}

      {isBaileysEngine && (
        <div className="compose-field">
          <label htmlFor="scm-6">{t('chats.status.recipients')}</label>
          {canReadContacts ? (
            <>
              <input
                id="scm-6"
                type="text"
                placeholder={t('common.search')}
                value={composeRecipientSearch}
                onChange={e => setComposeRecipientSearch(e.target.value)}
              />
              {/* A failed refetch keeps the contacts on screen, which can be out of date. */}
              {composeContactsQuery.isError && composeContacts.length > 0 && (
                <div className="error-banner" role="alert">
                  <AlertCircle size={20} />
                  <span className="error-banner-text">{t('dashboard.loadError')}</span>
                </div>
              )}
              <div className="compose-recipients">
                {composeContactsQuery.isLoading ? (
                  <div className="compose-recipients-empty">
                    <Loader2 className="animate-spin" size={16} />
                  </div>
                ) : composeContactsQuery.isError && composeContacts.length === 0 ? (
                  <div className="compose-recipients-empty">{t('dashboard.loadError')}</div>
                ) : filteredComposeContacts.length === 0 ? (
                  <div className="compose-recipients-empty">{t('chats.status.noContacts')}</div>
                ) : (
                  filteredComposeContacts.map(c => (
                    <label key={c.id} className="compose-recipient-row">
                      <input
                        type="checkbox"
                        checked={composeRecipients.includes(c.id)}
                        disabled={
                          !composeRecipients.includes(c.id) && composeRecipients.length >= STATUS_RECIPIENTS_MAX
                        }
                        onChange={() => toggleComposeRecipient(c.id)}
                      />
                      <span>{c.name || c.pushName || c.number || c.id}</span>
                    </label>
                  ))
                )}
              </div>
            </>
          ) : (
            <>
              <div className="compose-manual-recipient-row">
                <input
                  id="scm-6"
                  type="text"
                  dir="ltr"
                  placeholder={t('chats.status.manualRecipientPlaceholder')}
                  value={manualRecipientInput}
                  onChange={e => {
                    setManualRecipientInput(e.target.value);
                    if (manualRecipientError) setManualRecipientError(null);
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !isComposingKey(e.nativeEvent)) {
                      e.preventDefault();
                      addManualRecipients();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={addManualRecipients}
                  disabled={!manualRecipientInput.trim() || composeRecipients.length >= STATUS_RECIPIENTS_MAX}
                >
                  {t('chats.status.addRecipient')}
                </button>
              </div>
              <span className={manualRecipientError ? 'input-hint' : undefined} role="status">
                {manualRecipientError ?? ''}
              </span>
              <div className="compose-recipients">
                {composeRecipients.length === 0 ? (
                  <div className="compose-recipients-empty">{t('chats.status.manualRecipientsEmpty')}</div>
                ) : (
                  composeRecipients.map(id => (
                    <div key={id} className="compose-recipient-row compose-manual-recipient-item">
                      <bdi dir="ltr">{id}</bdi>
                      <button
                        type="button"
                        className="icon-btn compose-manual-recipient-remove"
                        onClick={() => toggleComposeRecipient(id)}
                        aria-label={t('chats.status.removeRecipient', { recipient: id })}
                        title={t('chats.status.removeRecipient', { recipient: id })}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
          <p className="input-hint">{t('chats.status.recipientsHint')}</p>
        </div>
      )}
    </Modal>
  );
}

export default StatusComposeModal;
