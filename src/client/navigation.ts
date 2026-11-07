const base = new URL('./', import.meta.url);
export const homeURL = () => base.pathname;
export const assetURL = (name: string) => new URL(name, base).href;
export function studioURL(room: string, view: 'studio' | 'takes' = 'studio', fragment = '') {
  const url = new URL(base);
  url.searchParams.set('studio', room);
  if (view === 'takes') url.searchParams.set('view', view);
  url.hash = fragment;
  return url.pathname + url.search + url.hash;
}
export const currentStudio = () => new URLSearchParams(location.search).get('studio') || location.pathname.match(/^\/studio\/([a-f0-9-]+)(?:\/takes)?$/)?.[1];
export const currentView = () => new URLSearchParams(location.search).get('view') === 'takes' || location.pathname.endsWith('/takes') ? 'takes' as const : 'studio' as const;
