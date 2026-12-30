import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');

/** The opening paragraph that says which gateway release each SDK addition needs (docs/18 quotes it). */
const requirementsParagraph = (path: string): string =>
  readFileSync(join(ROOT, path), 'utf8')
    .split('\n')
    .map(line => line.replace(/^>\s*/, ''))
    .find(line => line.startsWith('This document describes')) ?? '';

describe('SDK compatibility note', () => {
  // The JavaScript, Python, Go and Java types send these two customLinkPreview fields, and a gateway at
  // 0.26.0 refuses each one with 400: its CustomLinkPreviewDto carries only url, title and description,
  // and the global ValidationPipe runs with forbidNonWhitelisted. The note that lists the additions
  // needing a newer gateway has to name them. The PHP SDK takes a raw body with no preview shape.
  const PREVIEW_IMAGE_FIELDS = ['thumbnailUrl', 'thumbnailBase64'];

  it.each([
    'sdk/README.md',
    'sdk/javascript/README.md',
    'sdk/python/README.md',
    'sdk/go/README.md',
    'sdk/java/README.md',
    'docs/18-sdk-design.md',
  ])('%s names the customLinkPreview image fields among the additions that need a newer gateway', path => {
    const paragraph = requirementsParagraph(path).toLowerCase();
    expect(paragraph).not.toBe('');
    expect(PREVIEW_IMAGE_FIELDS.filter(field => !paragraph.includes(field.toLowerCase()))).toEqual([]);
  });

  // A gateway before 0.30.3 answers a PATCH config that carries `linkPreview` with 400 (forbidNonWhitelisted) and
  // stores the key unread at creation, so every SDK document says which release it needs. The PHP SDK sends the
  // same body, so its README is held to it too.
  it.each([
    'sdk/README.md',
    'sdk/javascript/README.md',
    'sdk/python/README.md',
    'sdk/go/README.md',
    'sdk/java/README.md',
    'sdk/php/README.md',
    'docs/18-sdk-design.md',
  ])(
    '%s names the gateway release that linkPreview, quietHours, minGapMs, maxPerHour, lastMessageFromMe and storeMedia need',
    path => {
      expect(requirementsParagraph(path)).toMatch(/`linkPreview` key of a session's config[^`]*OpenWA 0\.30\.3/);
      expect(requirementsParagraph(path)).toMatch(
        /`quietHours` key of a session's config and .{0,70} require OpenWA 0\.41\.3/,
      );
      expect(requirementsParagraph(path)).toMatch(
        /`minGapMs` and `maxPerHour` keys of a session's config require OpenWA 0\.43\.0/,
      );
      expect(requirementsParagraph(path)).toMatch(
        /lastMessageFromMe`.{0,300}`messages(?:\.|->)store_?Media`.{0,80} require OpenWA 0\.42\.1/i,
      );
    },
  );

  // The PHP note names its methods as `resource->method`, and calling a name the client lacks is an Error.
  it('sdk/php/README.md names only methods its resources define', () => {
    const named = [...requirementsParagraph('sdk/php/README.md').matchAll(/`(\w+)->(\w+)(?:\(\))?`/g)];
    expect(named.length).toBeGreaterThan(0);
    const missing = named
      .filter(([, resource, method]) => {
        const file = join(
          ROOT,
          'sdk/php/src/Resources',
          `${resource[0].toUpperCase()}${resource.slice(1)}Resource.php`,
        );
        return !existsSync(file) || !new RegExp(`public function ${method}\\(`).test(readFileSync(file, 'utf8'));
      })
      .map(([reference]) => reference);
    expect(missing).toEqual([]);
  });
});
