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
  testTimeout: 60000,
};
