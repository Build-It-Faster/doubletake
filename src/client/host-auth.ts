import { Clerk } from '@clerk/clerk-js';
import type { ClerkUIConstructor } from '@clerk/shared/types';
import { setHostToken } from './api';

declare global { interface Window { __internal_ClerkUICtor: ClerkUIConstructor } }
let pending: Promise<Clerk> | undefined;
export function loadHostAuth(key: string) {
  pending ??= (async () => {
    const domain = atob(key.replace(/^pk_(test|live)_/, '')).replace(/\$$/, '');
    if (!/^pk_(test|live)_/.test(key) || !/^[a-z0-9.-]+$/.test(domain)) throw new Error('Host sign-in is not configured.');
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `https://${domain}/npm/@clerk/ui@1/dist/ui.browser.js`;
      script.async = true; script.crossOrigin = 'anonymous';
      script.onload = () => resolve(); script.onerror = () => reject(new Error('Host sign-in could not load. Please retry.'));
      document.head.append(script);
    });
    const clerk = new Clerk(key);
    await clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
    setHostToken(() => clerk.session?.getToken() ?? Promise.resolve(null));
    clerk.mountUserButton(document.querySelector<HTMLDivElement>('#host-profile')!);
    return clerk;
  })().catch(error => { pending = undefined; throw error; });
  return pending;
}
