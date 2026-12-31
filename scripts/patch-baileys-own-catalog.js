/**
 * Read the account's own catalog the way WhatsApp Web does.
 *
 * Since 7.2.1 `getCatalog` and `getCollections` ask over the `w:mex` channel, which WhatsApp refuses for a
 * business's own catalog: every read ends in `GraphQL server error: Bad Request` (WhiskeySockets/Baileys#3173).
 * The `w:biz:catalog` query of earlier releases is no longer answered at all. WhatsApp Web sends its own-catalog
 * queries to Facebook's GraphQL API with the business's access token, which the library already does for the
 * catalog mutations, so the two reads take that route here. A read of another business keeps the library's request.
 *
 * The edit of `business-graphql.js` changes nothing on its own, so a run cut between files is finished by
 * the next one. Exact and self-disabling like the other patchers: an unknown shape fails before anything is written.
 *
 * Retire the read patches after WhiskeySockets/Baileys#3257 ships. Keep createOwnCatalog until
 * Baileys exposes the separate first-product initialization mutation.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

const SEND_FIND = `    const executeCatalogMutation = async (docId, input) => {
        for (let attempt = 0;; attempt++) {
            const token = await getAccessToken();
            try {
                return await sendGraphQL(docId, token.token, { input: { ...input, actor_id: token.actorId } });`;

const SEND_REPLACE = `    const executeCatalogMutation = async (docId, input, request) => {
        for (let attempt = 0;; attempt++) {
            const token = await getAccessToken();
            try {
                // OpenWA: a query of the own catalog names its variables \`request\` and carries no actor
                return await sendGraphQL(docId, token.token, request ? { request } : { input: { ...input, actor_id: token.actorId } });`;

const CATALOG_FIND = `    const getCatalog = async ({ jid, limit, cursor }) => {
        const response = await executeWMexQuery({`;

const CATALOG_REPLACE = `    // OpenWA: WhatsApp refuses the w:mex queries for the own catalog, which WhatsApp Web reads from Facebook's GraphQL
    // API (WAWebBizCatalogManagementFetchCatalogQuery, WAWebBizCatalogManagementFetchCollectionsQuery).
    const isOwnCatalog = (jid) => !jid ||
        [authState.creds.me?.id, authState.creds.me?.lid].some(own => own && jidNormalizedUser(own) === jidNormalizedUser(jid));
    const getCatalog = async ({ jid, limit, cursor }) => {
        if (isOwnCatalog(jid)) {
            const own = await businessGraphQL.executeCatalogMutation('9957894520961099', undefined, {
                product_catalog: {
                    jid: catalogJid(),
                    allow_shop_source: false,
                    width: '100',
                    height: '100',
                    limit: String(limit || 10),
                    ...(cursor ? { after: cursor } : {})
                },
                platform: 'WEB'
            });
            return parseCatalogGraphQL(own.xfb_whatsapp_catalog);
        }
        const response = await executeWMexQuery({`;

const COLLECTIONS_FIND = `    const getCollections = async (jid, limit = 51) => {
        const response = await executeWMexQuery({`;

const COLLECTIONS_REPLACE = `    const getCollections = async (jid, limit = 51) => {
        if (isOwnCatalog(jid)) {
            const own = await businessGraphQL.executeCatalogMutation('9687699931342731', undefined, {
                collections: {
                    biz_jid: catalogJid(),
                    collection_limit: String(limit),
                    item_limit: String(limit),
                    width: '100',
                    height: '100'
                }
            });
            return parseCollectionsGraphQL(own.xfb_whatsapp_catalog_collections);
        }
        const response = await executeWMexQuery({`;

const CREATE_FIND = `        getCatalog,`;
const CREATE_REPLACE = `        // WAWebBizCatalogManagementCreateCatalogMutation, always for the linked business.
        createOwnCatalog: async () => {
            const result = await businessGraphQL.executeCatalogMutation('29232780583035464', {
                product_catalog: { biz_jid: catalogJid() },
                platform: 'WEB'
            });
            return result.xfb_whatsapp_catalog_create?.success === true;
        },
        getCatalog,`;

const COLLECTION_CREATE_FIND = `        getCollections,`;
const COLLECTION_CREATE_REPLACE = `        // WAWebBizCatalogManagementCreateCollectionMutation
        createOwnCollection: async (name, productIds, sessionId) => {
            const result = await businessGraphQL.executeCatalogMutation('29361942130088470', {
                collection: { name, product_ids: productIds, biz_jid: catalogJid(), catalog_session_id: sessionId }
            });
            return result.xfb_whatsapp_catalog_create_collection?.collection?.id;
        },
        getCollections,`;

// The native parser keeps only the thumbnail and original of the first image. Retain the
// ordered originals for edits, including missing entries so an incomplete set fails closed.
const MEDIA_FIND = `    const image = product.media?.images?.[0];
    return {`;
const MEDIA_REPLACE = `${MEDIA_FIND}
        originalImageUrls: product.media?.images?.map(item => item?.original_image_url),`;

// Reuse CDN references from the linked catalog without downloading or re-uploading them.
const UPDATE_FIND = `        update = await uploadingNecessaryImagesOfProduct(update, waUploadToServer);`;
const UPDATE_REPLACE = `        update = update.originalImageUrls
            ? { ...update, images: update.originalImageUrls.map(url => ({ url })) }
            : await uploadingNecessaryImagesOfProduct(update, waUploadToServer);`;

/** Each file with its edits, in the order they are written. */
const FILES = [
  [path.join('lib', 'Socket', 'business-graphql.js'), [['request', SEND_FIND, SEND_REPLACE]]],
  [
    path.join('lib', 'Socket', 'business.js'),
    [
      ['catalog', CATALOG_FIND, CATALOG_REPLACE],
      ['collections', COLLECTIONS_FIND, COLLECTIONS_REPLACE],
      ['create', CREATE_FIND, CREATE_REPLACE],
      ['createCollection', COLLECTION_CREATE_FIND, COLLECTION_CREATE_REPLACE],
      ['reuseImages', UPDATE_FIND, UPDATE_REPLACE],
    ],
  ],
  [path.join('lib', 'Utils', 'business.js'), [['originalImages', MEDIA_FIND, MEDIA_REPLACE]]],
];

const occurrences = (source, text) => source.split(text).length - 1;
const isCurrent = (source, edits) => edits.every(([, , replace]) => occurrences(source, replace) === 1);

/** Apply the transform. Returns {skipped, reason} or {note}. */
function applyOwnCatalogPatch(baileysDir = DEFAULT_BAILEYS) {
  const writes = [];
  for (const [relative, edits] of FILES) {
    const file = path.join(baileysDir, relative);
    if (!fs.existsSync(file)) throw new Error(`@whiskeysockets/baileys ${relative} not found at ${file}`);
    let source = fs.readFileSync(file, 'utf8');
    if (isCurrent(source, edits)) continue;
    for (const [label, find, replace] of edits) {
      // Upgrade installations that already have just the two read patches.
      if (occurrences(source, replace) === 1 && occurrences(source.replace(replace, ''), find) === 0) continue;
      const found = occurrences(source, find);
      if (found !== 1) {
        throw new Error(
          `expected exactly 1 ${label} site in ${relative}, found ${found}; no files written. The upstream shape ` +
            'changed, so check whether the library reads the own catalog itself now and this patcher can go',
        );
      }
      source = source.replace(find, () => replace);
    }
    writes.push([file, source]);
  }
  if (writes.length === 0) return { skipped: true, reason: 'already patched' };
  for (const [file, source] of writes) writeFileAtomic(file, source);
  return { note: "the account's own catalog is read from the API WhatsApp Web uses" };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyOwnCatalogPatch();
    console.log(`patch-baileys-own-catalog: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-own-catalog: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-own-catalog: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

/** The stand-down branch above as a predicate, for the startup guard (engine-patch-status.ts). Unreadable reads as applied. */
function isApplied(baileysDir = DEFAULT_BAILEYS) {
  try {
    return FILES.every(([relative, edits]) =>
      isCurrent(fs.readFileSync(path.join(baileysDir, relative), 'utf8'), edits),
    );
  } catch {
    return true;
  }
}

module.exports = { applyOwnCatalogPatch, isApplied, FILES };
