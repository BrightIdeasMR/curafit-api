// Ambient Cloudflare Workers & CuraFit Backend Env Type Declarations

declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T = unknown> {
    getStore(): T | undefined;
    run<R>(store: T, fn: (...args: unknown[]) => R): R;
  }
}

interface D1PreparedStatement {
    bind(...values: unknown[]): D1PreparedStatement;
    first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results?: T[]; success?: boolean; meta?: Record<string, unknown> }>;
    run(): Promise<{ success?: boolean; meta?: { changes?: number } }>;
  }

  interface D1Database {
    prepare(query: string): D1PreparedStatement;
    batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<Array<{ results?: T[]; success?: boolean; meta?: Record<string, unknown> }>>;
  }

  interface RateLimitBinding {
    limit(opts: { key: string }): Promise<{ success: boolean }>;
  }

  interface KVNamespaceBinding {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
    delete(key: string): Promise<void>;
  }

  interface QueueBinding {
    send(body: unknown): Promise<void>;
    sendBatch(messages: Array<{ body: unknown }>): Promise<void>;
  }

  interface CuraFitWorkerEnv {
    DB?: D1Database;
    CURAFIT_MEDIA_BUCKET?: unknown;
    CACHE_KV?: KVNamespaceBinding;
    PUSH_QUEUE?: QueueBinding;
    RATE_LIMITER_AUTH?: RateLimitBinding;
    RATE_LIMITER_AI?: RateLimitBinding;
    RATE_LIMITER_SYNC?: RateLimitBinding;
    RATE_LIMITER_API?: RateLimitBinding;
    AUTH_JWT_SECRET?: string;
    PUBLIC_CDN_BASE_URL?: string;
    CATALOG_PUBLIC_BASE_URL?: string;
    CATALOG_SQLITE_BUNDLE_URL?: string;
    APPLE_BUNDLE_ID?: string;
    GOOGLE_PLAY_PACKAGE_NAME?: string;
    GOOGLE_PUBSUB_OIDC_AUDIENCE?: string;
    GOOGLE_PUBSUB_SERVICE_ACCOUNT_EMAIL?: string;
    STRICT_STORE_VERIFICATION?: string;
    ENFORCE_PRO_ENTITLEMENTS?: string;
    AUTO_PRO_NEW_ACCOUNTS?: string;
    ALLOW_DEV_ENTITLEMENT_SANDBOX?: string;
    ENABLE_ISOLATE_CACHE?: string;
    [key: string]: unknown;
  }
