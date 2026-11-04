// The OpenTofu bundle build replaces this with immutable, base64-encoded UI assets.
// Wrangler local development uses its ASSETS binding instead.
export const builtAssets: Record<string, { body: string; type: string; etag: string }> = {};
