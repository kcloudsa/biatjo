/**
 * Required-infrastructure helpers for integration tests.
 *
 * Availability is probed once by tests/support/globalSetup.js. A test that
 * declares a dependency:
 *  - runs normally when it is available;
 *  - is reported as SKIPPED when it is not and ALLOW_SKIP_INFRA_TESTS=true;
 *  - otherwise FAILS with a message naming the missing service.
 * Tests never silently return early from their body.
 */
export type Infra = 'mongo' | 'redis';

const probed = (dep: Infra) => process.env[dep === 'mongo' ? 'INFRA_MONGO' : 'INFRA_REDIS'];

/** True when the dependency is up (unknown probe = assume up and let the test report errors). */
export const infraAvailable = (dep: Infra) => probed(dep) !== '0';
/** ALLOW_SKIP_INFRA is the name used by tests/acceptance; both are accepted. */
export const skipAllowed = () => process.env.ALLOW_SKIP_INFRA_TESTS === 'true' || process.env.ALLOW_SKIP_INFRA === 'true';
export const missing = (deps: Infra[]) => deps.filter((d) => !infraAvailable(d));

const describeMissing = (deps: Infra[]) =>
  `${deps.map((d) => (d === 'mongo' ? 'MongoDB (TEST_DB_URI / mongodb://127.0.0.1:27017)' : 'Redis (TEST_REDIS_URL / redis://127.0.0.1:6379/15)')).join(' and ')} not reachable. ` +
  'Start it, or set ALLOW_SKIP_INFRA_TESTS=true to skip tests that need it.';

/** `it` that requires infrastructure. */
export const itInfra = (deps: Infra[], name: string, fn: () => Promise<unknown> | unknown, timeout?: number) => {
  const gone = missing(deps);
  const body = async () => {
    await fn();
  };
  if (!gone.length) return it(name, body, timeout);
  if (skipAllowed()) return it.skip(`${name} [needs ${gone.join('+')}]`, body);
  return it(name, () => {
    throw new Error(describeMissing(gone));
  });
};

/** True when the setup code of a suite should run (dependencies present). */
export const setupAllowed = (deps: Infra[]) => missing(deps).length === 0;

/** Called when a dependency could not be reached in setup code: throws unless skipping is allowed. */
export const requireOrSkip = (dep: Infra, detail: string): void => {
  if (skipAllowed()) return;
  throw new Error(`${dep === 'mongo' ? 'MongoDB' : 'Redis'} is required (${detail}). Start it, or set ALLOW_SKIP_INFRA_TESTS=true to skip tests that need it.`);
};
