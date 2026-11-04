import { clerkOrigin } from './host-auth';

export function contentSecurityPolicy(clerkKey: string, local = false) {
  const clerk = clerkKey ? clerkOrigin(clerkKey) : '';
  const scripts = clerk ? `${clerk} https://challenges.cloudflare.com https://*.protect.clerk.com` : '';
  return `default-src 'self'; script-src 'self' ${scripts}; style-src 'self'${clerk ? " 'unsafe-inline'" : ''}; connect-src 'self' https: wss:${local ? ' ws:' : ''}; media-src 'self' blob:; img-src 'self' data: blob: https://img.clerk.com; worker-src 'self' blob:; frame-src 'self' ${scripts}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`;
}
