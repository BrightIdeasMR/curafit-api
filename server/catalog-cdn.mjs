// Single source of truth for public CDN base URL resolution (zero hardcoded *.r2.dev literals).

const DEFAULT_PUBLIC_CDN_BASE_URL = 'https://cdn.curafit.app';

function isLegacyR2DevUrl(rawUrl) {
  try {
    return /^https:\/\/pub-[a-z0-9]+\.r2\.dev$/i.test(new URL(rawUrl).origin);
  } catch {
    return false;
  }
}

/**
 * Resolves the configured public CDN origin from Worker env bindings.
 * @param {Record<string, unknown> | undefined} [env]
 * @returns {string}
 */
export function resolvePublicCdnBaseUrl(env) {
  const configured = String(env?.PUBLIC_CDN_BASE_URL || env?.CATALOG_PUBLIC_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  return configured || '';
}

/**
 * Rewrites a relative catalog path or legacy host URL onto the configured public CDN origin.
 * @param {string | null | undefined} pathOrUrl
 * @param {Record<string, unknown> | undefined} [env]
 * @returns {string}
 */
export function resolvePublicCdnUrl(pathOrUrl, env) {
  const raw = String(pathOrUrl || '').trim();
  if (!raw) return '';
  const baseUrl = resolvePublicCdnBaseUrl(env) || DEFAULT_PUBLIC_CDN_BASE_URL;
  if (/^https?:\/\//i.test(raw)) {
    if (baseUrl && isLegacyR2DevUrl(raw) && !isLegacyR2DevUrl(baseUrl)) {
      const parsed = new URL(raw);
      return `${baseUrl}${parsed.pathname}${parsed.search}`;
    }
    return raw;
  }
  return `${baseUrl}/${raw.replace(/^\/+/, '')}`;
}

/**
 * Resolves the offline SQLite catalog bundle URL when configured.
 * @param {Record<string, unknown> | undefined} [env]
 * @returns {string | null}
 */
export function resolveCatalogBundleUrl(env) {
  const explicit = String(env?.CATALOG_SQLITE_BUNDLE_URL || '').trim();
  const base = resolvePublicCdnBaseUrl(env);
  if (explicit) {
    if (base && isLegacyR2DevUrl(explicit) && !isLegacyR2DevUrl(base)) {
      const parsed = new URL(explicit);
      return `${base}${parsed.pathname}${parsed.search}`;
    }
    return explicit;
  }
  return base ? `${base}/v1/bundles/catalog-v6.sqlite.gz` : null;
}

/**
 * Resolves full SQLite catalog bundle metadata for /v1/capabilities.
 * @param {Record<string, unknown> | undefined} [env]
 * @returns {{ sqliteBundleUrl: string | null, sha256: string | null, sizeBytes: number | null }}
 */
export function resolveCatalogBundleMetadata(env) {
  return {
    sqliteBundleUrl: resolveCatalogBundleUrl(env),
    sha256: env?.CATALOG_SQLITE_BUNDLE_SHA256 ? String(env.CATALOG_SQLITE_BUNDLE_SHA256) : null,
    sizeBytes: env?.CATALOG_SQLITE_BUNDLE_SIZE_BYTES ? Number(env.CATALOG_SQLITE_BUNDLE_SIZE_BYTES) : null
  };
}
