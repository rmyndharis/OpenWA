import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contactCards, contactSnippet, isVCardBody, parseVCard, parseVCards } from './vcard.ts';
import { isolateNumber } from './formatPhone.ts';

const SAMPLE = `BEGIN:VCARD
VERSION:3.0
N:;Carlos;;;
FN:Carlos
item1.TEL;waid=5491161862313:+54 9 11 6186-2313
item1.X-ABLabel:Casa
END:VCARD`;

test('parseVCard reads FN, TEL and waid from a WhatsApp share', () => {
  assert.deepEqual(parseVCard(SAMPLE), {
    name: 'Carlos',
    phone: '+54 9 11 6186-2313',
    waid: '5491161862313',
  });
});

test('parseVCards joins a multi-contact body', () => {
  const second = SAMPLE.replaceAll('Carlos', 'Ana').replace('5491161862313', '5491111111111');
  const cards = parseVCards(`${SAMPLE}\n${second}`);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].name, 'Carlos');
  assert.equal(cards[1].name, 'Ana');
});

test('contactSnippet prefers name · phone over raw vCard text', () => {
  assert.equal(contactSnippet(SAMPLE, 'Contact'), `Carlos · ${isolateNumber('+54 9 11 6186-2313')}`);
  assert.equal(contactSnippet('BEGIN:VCARD\nEND:VCARD', 'Contact'), 'Contact');
  assert.equal(isVCardBody(SAMPLE), true);
  assert.equal(isVCardBody('hello'), false);
});

test('contactSnippet joins the names of several cards, and a card with no name gives its phone', () => {
  const second = SAMPLE.replaceAll('Carlos', 'Ana').replace('5491161862313', '5491111111111');
  assert.equal(contactSnippet(`${SAMPLE}\n${second}`, 'Contact'), 'Carlos, Ana');
  const nameless = 'BEGIN:VCARD\nTEL;waid=34600000000:+34 600 000 000\nEND:VCARD';
  assert.equal(contactSnippet(`${SAMPLE}\n${nameless}`, 'Contact'), `Carlos, ${isolateNumber('+34 600 000 000')}`);
  // Cards that hold neither a name nor a phone are no contacts: the label stands in for them.
  assert.equal(contactSnippet('BEGIN:VCARD\nEND:VCARD\nBEGIN:VCARD\nEND:VCARD', 'Contact'), 'Contact');
});

test('parseVCard takes FN over N wherever N stands', () => {
  // WhatsApp writes N first, and N alone drops the prefix.
  const card =
    'BEGIN:VCARD\nVERSION:3.0\nN:Doe;John;;Dr.;\nFN:Dr. John Doe\nTEL;waid=15550009999:+1 555 000 9999\nEND:VCARD';
  assert.equal(parseVCard(card).name, 'Dr. John Doe');
  assert.equal(parseVCard(card.replace('FN:Dr. John Doe\n', '')).name, 'John Doe');
});

test('parseVCard takes the number that is on WhatsApp over one listed before it', () => {
  // WhatsApp lists every number of the contact and marks with a waid only those that have an account.
  const card = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'N:;Carlos;;;',
    'FN:Carlos',
    'item1.TEL:+54 11 4000-1234',
    'item1.X-ABLabel:Casa',
    'item2.TEL;waid=5491161862313:+54 9 11 6186-2313',
    'item2.X-ABLabel:Celular',
    'item3.TEL;waid=5491170000000:+54 9 11 7000-0000',
    'END:VCARD',
  ].join('\n');
  assert.deepEqual(parseVCard(card), { name: 'Carlos', phone: '+54 9 11 6186-2313', waid: '5491161862313' });
  assert.equal(contactSnippet(card, 'Contact'), `Carlos · ${isolateNumber('+54 9 11 6186-2313')}`);
});

test('parseVCard takes the first number when none is on WhatsApp', () => {
  const card = 'BEGIN:VCARD\nFN:Ana\nTEL:+54 11 4000-1234\nTEL;waid=:+54 11 4000-5678\nEND:VCARD';
  assert.deepEqual(parseVCard(card), { name: 'Ana', phone: '+54 11 4000-1234', waid: '541140001234' });
});

test('text that is not a vCard is never read as one', () => {
  assert.deepEqual(parseVCards('FN:Mallory\nTEL:+1 555 000 0000'), []);
  assert.equal(contactSnippet('Note: FN:Mallory', 'Contact'), 'Note: FN:Mallory');
});

test('contactCards names a contact the gateway sent by its stored body', () => {
  assert.deepEqual(contactCards('📇 Carol Jones'), [{ name: 'Carol Jones', phone: '', waid: '' }]);
  assert.deepEqual(contactCards(SAMPLE), [parseVCard(SAMPLE)]);
  assert.deepEqual(contactCards(''), []);
  assert.deepEqual(contactCards(undefined), []);
  assert.deepEqual(contactCards('📇 '), []);
  assert.deepEqual(contactCards('BEGIN:VCARD\nEND:VCARD'), []);
});
