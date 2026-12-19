import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const nmDir = process.env.OPENWA_PLAYWRIGHT_NODE_MODULES;
if (nmDir && typeof registerHooks === 'function') {
  const anchorURL = pathToFileURL(join(nmDir, '_anchor.js')).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === '@playwright/test' ||
        specifier.startsWith('@playwright/test/') ||
        specifier === 'playwright' ||
        specifier.startsWith('playwright/')
      ) {
        return nextResolve(specifier, { ...context, parentURL: anchorURL });
      }
      return nextResolve(specifier, context);
    },
  });
}
