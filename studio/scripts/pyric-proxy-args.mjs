/**
 * Pyric CLI arguments that let a private HTTPS proxy, such as Tailscale Serve, reach Studio.
 *
 * Pyric accepts a page only from its own port or a port named explicitly, and Studio's page
 * and Pyric's WebSocket use different public ports. So each host is passed twice: alone, for
 * Pyric's own port, and with the public page port.
 *
 * Remote browsers must still pair once per Pyric start at `/__pyric/unlock`.
 */
export function pyricProxyArgs({ hosts, pagePort, publicOrigin }) {
  const names = (hosts ?? '')
    .split(',')
    .map((host) => host.trim().replace(/^\*\./, '.'))
    .filter(Boolean);
  if (names.length === 0) return [];
  const port = publicOrigin ? new URL(publicOrigin).port : pagePort;
  return ['--proxy', names.flatMap((name) => (port ? [name, `${name}:${port}`] : [name])).join(',')];
}

/** Reads the same settings Studio's launchers use. */
export function pyricProxyArgsFromEnv(env, pagePort) {
  return pyricProxyArgs({
    hosts: env.MDMEDIA_ALLOWED_DEV_ORIGINS,
    pagePort,
    publicOrigin: env.MDMEDIA_PUBLIC_ORIGIN,
  });
}
