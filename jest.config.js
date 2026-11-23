/** @type {import('ts-jest/dist/types').InitialOptionsTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  modulePathIgnorePatterns: ['<rootDir>/dist/'],
  setupFilesAfterEnv: ['<rootDir>/tests/jest.setup.ts'],
  // Probes MongoDB/Redis once; tests needing them fail clearly when they are down
  // (ALLOW_SKIP_INFRA_TESTS=true skips them instead). See tests/support/infra.ts.
  globalSetup: '<rootDir>/tests/support/globalSetup.js',
  testMatch: ['**/tests/**/*.test.ts'],
  // Suites for e-commerce features that are disabled in this app: their
  // routers are commented out in src/api/index.ts (or empty) and the modules
  // they import do not exist. Remove an entry when its feature is re-enabled.
  testPathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/tests/addresses/',
    '<rootDir>/tests/brands/',
    '<rootDir>/tests/cart/',
    '<rootDir>/tests/categories/',
    '<rootDir>/tests/collections/',
    '<rootDir>/tests/orders/',
    '<rootDir>/tests/products/',
    '<rootDir>/tests/purchased-items/',
    '<rootDir>/tests/reviews/',
  ],
  testTimeout: 60000,
};
