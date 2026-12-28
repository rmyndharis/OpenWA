// i18n keys for enum values the API sends as raw keys.
import type { TFunction } from 'i18next';
import type { WebhookFilterCondition } from '../services/api';

/**
 * The key naming a message type where the type is a category: a chart slice, a webhook filter
 * value. `unknown` there is an unclassified type, so it cannot use chats.messageType.unknown, the
 * reply banner's generic "Message", which would read as "any message".
 */
export const messageTypeLabelKey = (type: string): string =>
  type === 'unknown' ? 'chats.messageType.unknownType' : `chats.messageType.${type}`;

/**
 * A webhook filter value in words, for the enum fields (message type, chat kind). Any other field,
 * or a value with no label, reads as the raw value the filter sends.
 */
export function filterValueLabel(t: TFunction, field: string, value: string): string {
  const key = field === 'type' ? messageTypeLabelKey(value) : field === 'kind' ? `chats.kind.${value}` : undefined;
  return key ? t(key, { defaultValue: value }) : value;
}

// A value keeps its own direction inside the sentence: in an Arabic page "15550001111@c.us" would split at the sign.
const isolated = (value: string): string => `\u2068${value}\u2069`;

/** One-line, human-readable summary of a condition, reusing the FilterBuilder labels. */
export function conditionSummary(c: WebhookFilterCondition, t: TFunction): string {
  const field = t(`webhooks.filters.fields.${c.field}`, { defaultValue: c.field });
  const operator = t(`webhooks.filters.operators.${c.operator}`, { defaultValue: c.operator });
  let value: string;
  if (typeof c.value === 'boolean') {
    value = c.value ? t('webhooks.filters.yes') : t('webhooks.filters.no');
  } else if (Array.isArray(c.value)) {
    value = c.value.map(v => isolated(filterValueLabel(t, c.field, v))).join(', ');
  } else {
    value = isolated(`"${c.value}"`);
  }
  const caseNote = c.caseSensitive ? ` · ${t('webhooks.filters.caseSensitive')}` : '';
  return `${field} ${operator} ${value}${caseNote}`;
}
