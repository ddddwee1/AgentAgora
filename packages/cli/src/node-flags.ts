const caFlags = ['--use-system-ca', '--use-bundled-ca', '--use-openssl-ca'];

/**
 * Node flags so spawned Agora processes honor standard HTTP(S)_PROXY variables and the host
 * trust store without requiring Node-specific environment variables in every shell.
 */
export function nodeNetworkFlags(
  env: NodeJS.ProcessEnv = process.env,
  allowed: ReadonlySet<string> = process.allowedNodeEnvironmentFlags,
): string[] {
  const configured = env.NODE_OPTIONS?.trim().split(/\s+/).filter(Boolean) ?? [];
  const has = (flag: string) => configured.includes(flag);
  const flags: string[] = [];
  if (
    allowed.has('--use-env-proxy') &&
    env.NODE_USE_ENV_PROXY === undefined &&
    !has('--use-env-proxy') &&
    !has('--no-use-env-proxy')
  ) {
    flags.push('--use-env-proxy');
  }
  if (allowed.has('--use-system-ca') && !caFlags.some(has)) {
    flags.push('--use-system-ca');
  }
  return flags;
}
