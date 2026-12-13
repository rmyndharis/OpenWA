'use strict';

const baseConfig = require('./jest.config.cjs');
const docSpecs = require('./jest.doc-specs.cjs');

const { testRegex: _removedTestRegex, ...rest } = baseConfig;

/** @type {import('jest').Config} */
module.exports = {
  ...rest,
  testPathIgnorePatterns: ['/node_modules/'],
  testMatch: docSpecs.map(spec => `<rootDir>/${spec.replace(/^src\//, '')}`),
};
