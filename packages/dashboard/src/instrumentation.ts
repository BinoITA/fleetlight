// Runs once when the server starts: the production entry (server.mjs, run by
// `pnpm --filter dashboard start`) and `next dev`. A dashboard without its
// secrets would have no way to authenticate anyone, so it refuses to start
// and names what is missing, rather than running open. DEMO_MODE does not
// bypass this.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  // `next build` loads this file too; secrets are a run-time concern only.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const { getAuthConfig, MissingConfigError } = await import('./lib/auth/config');
  try {
    getAuthConfig();
  } catch (err) {
    if (err instanceof MissingConfigError) {
      console.error(`\n${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}
