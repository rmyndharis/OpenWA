import type { TFunction } from 'i18next';
import { REQUEST_TIMEOUT_MESSAGE } from '../services/api.ts';

/** `text` with the reason of a request that got no answer in the reader's language, and that it may have been done. */
export const wordTimeout = (text: string, t: TFunction): string =>
  text.replace(REQUEST_TIMEOUT_MESSAGE, () => t('toast.requestTimeout'));
