import type { TFunction } from 'i18next';
import { REQUEST_TIMEOUT_MESSAGE } from '../services/api.ts';

/**
 * Whether `text` says that the gateway cannot be reached. Browser fetch rejections: Chromium 'Failed to fetch', Firefox
 * 'NetworkError ...', WebKit exactly 'Load failed' (compared whole, so 'download failed ...' is not one). A proxy
 * answering 502/503 with a non-JSON body surfaces as exactly 'HTTP <status>' (see handleErrorResponse). A 504 is not
 * one: the proxy reached the gateway and stopped waiting, so the request (an import, a restart) may still be running.
 * Nor is 'Failed to fetch plugin catalog: ...', which the gateway itself answers.
 */
export const isConnectionLost = (text: string): boolean =>
  /failed to fetch(?! plugin catalog)|networkerror|^load failed$|^http 50[23]$/i.test(text.trim());

/**
 * What a failed request says, worded for the reader: that the gateway cannot be reached, or that it did not answer in
 * time and a change may have been made all the same. Any other text is left as it is.
 */
export const wordRequestError = (text: string, t: TFunction): string =>
  isConnectionLost(text)
    ? t('toast.connectionLost.message')
    : text.replace(REQUEST_TIMEOUT_MESSAGE, () => t('toast.requestTimeout'));

/** The same for a read, which changes nothing, and for a page that says itself what may have been done. */
export const wordReadError = (text: string, t: TFunction): string =>
  text === REQUEST_TIMEOUT_MESSAGE ? t('toast.noAnswer') : wordRequestError(text, t);
