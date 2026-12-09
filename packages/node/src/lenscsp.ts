// Its own module, with nothing else: the phone app's worker (on Bare) serves lens views too.

/** The hosts as CSP sources, HTTPS only: "api.example.com" and "*.example.com" as they are, anything else left out. */
export function lensSources(net: readonly string[] | undefined): string {
  return (net ?? [])
    .filter((host) => /^(\*\.)?([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host))
    .map((host) => `https://${host}`)
    .join(' ');
}

/**
 * How a board's client service's view (or a group widget's) is served, wherever it is: sandboxed (an origin of its
 * own, scripts only), no forms, no navigating its parent. All it knows is what the board view hands it by postMessage.
 * Its scripts may start workers from blob: URLs, as a map renderer does. Without hosts it has no network at all; with
 * the hosts its manifest names ("net") and its member allowed, it may fetch from and show images of those over HTTPS,
 * and nothing else.
 */
export function lensCsp(net?: readonly string[], served?: string): string {
  const hosts = lensSources(net);
  const extra = hosts ? ` ${hosts}` : '';
  // Where the view is served from, by name beside 'self': a sandboxed page has an origin of its own, and an iPhone's
  // WebKit takes 'self' for that one, which nothing comes from. A view's own scripts and styles were refused there,
  // and what was left was its bare page: a heading and a few buttons (martl's iPhone, 9.12.2026).
  const self = served && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(served) ? `'self' ${served}` : "'self'";
  return `sandbox allow-scripts; default-src 'none'; script-src ${self} 'unsafe-inline'; worker-src blob:; style-src ${self} 'unsafe-inline'; img-src ${self} data: blob:${extra}; font-src ${self} data:; media-src ${self} data: blob:${extra}; connect-src ${hosts || "'none'"}; form-action 'none'; base-uri 'none'`;
}

/** A view without a network, as every view was before "net". */
export const LENS_CSP = lensCsp();
