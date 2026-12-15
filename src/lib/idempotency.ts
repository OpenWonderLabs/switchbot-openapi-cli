/**
 * In-memory LRU cache for idempotent request deduplication.
 * Caches the outcome of a keyed operation for 60 seconds;
 * duplicate keys within the window return the cached result (with a
 * `replayed: true` marker). Duplicate keys within the window for a DIFFERENT
 * (command, parameter) shape raise {@link IdempotencyConflictError}.
 *
 * Keys are stored in-memory as a SHA-256 fingerprint of the user-provided
 * key — the original string never touches the Map keys, so a later heap dump
 * or inadvertent log capture does not leak the raw token.
 *
 * Eviction is true LRU: each cache hit moves the entry to the back of the
 * Map's insertion-order so the oldest-unused entry is always at the front.
 *
 * Process-local only — not shared across replicas.
 */

import crypto from 'node:crypto';
import { CredentialChangePendingError, readCredentialScope } from '../credentials/scope.js';

const DEFAULT_TTL_MS = 60000; // 60 seconds
const DEFAULT_MAX_ENTRIES = 1024;

export class IdempotencyConflictError extends Error {
  constructor(
    message: string,
    public readonly key: string,
    public readonly existingShape: string,
    public readonly newShape: string,
  ) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function fingerprintIdempotencyKey(key: string): string {
  return hashKey(key).slice(0, 12);
}

// Sentinel for undefined — JSON.stringify never emits a raw NUL byte, so this
// string cannot be confused with any serialised value.
const UNDEFINED_SENTINEL = '\x00undefined\x00';

export interface IdempotencyRequestShape {
  deviceId: string;
  command: string;
  commandType: string;
  parameter: unknown;
}

function sortedJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  // Sort top-level keys for canonical representation. Parameters passed to
  // SwitchBot commands are shallow objects, so one level is sufficient.
  const sorted = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  );
  return JSON.stringify(sorted);
}

function shapeSignature(shape: IdempotencyRequestShape): string {
  let parameter: string;
  if (shape.parameter === undefined) {
    parameter = UNDEFINED_SENTINEL;
  } else {
    try {
      parameter = sortedJsonStringify(shape.parameter);
    } catch {
      parameter = String(shape.parameter);
    }
  }
  return JSON.stringify([shape.deviceId, shape.command, shape.commandType, parameter]);
}

export class IdempotencyCache {
  private cache = new Map<string, { result: unknown; expiresAt: number; shape: string; profile?: string }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private generation = 0;
  private profileGenerations = new Map<string, number>();

  constructor(
    ttlMs = DEFAULT_TTL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly resolveScope?: typeof readCredentialScope,
  ) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  /**
   * Execute fn if the key is not cached, or return the cached result if it is.
   * On new execution, caches the result for ttlMs.
   *
   * When `shape` is provided, a cached hit is validated against the original
   * request fingerprint; mismatched shape raises
   * {@link IdempotencyConflictError}.
   *
   * `profile` is an opaque namespace. The account-bound cache resolves it
   * to a credential scope and revision before replaying any result.
   * Callers that omit `profile` retain an unscoped bucket, which survives
   * {@link clearForProfile} by design.
   *
   * Returns a tuple-esque object with `replayed: true` when the cached
   * result is served. The `result` field is the original cached value.
   */
  async run<T>(
    key: string | undefined,
    fn: () => Promise<T>,
    shape?: IdempotencyRequestShape,
    profile?: string,
  ): Promise<{ result: T; replayed: boolean }> {
    if (key === undefined || key === null) {
      const result = await fn();
      return { result, replayed: false };
    }

    const scope = profile === undefined ? undefined : this.resolveScope?.(profile);
    const hashed = hashKey(JSON.stringify([scope?.key ?? profile, scope?.revision, key]));
    const generation = this.generation;
    const profileGeneration = profile === undefined ? 0 : this.profileGenerations.get(profile) ?? 0;
    const now = Date.now();
    const cached = this.cache.get(hashed);
    const currentShape = shape ? shapeSignature(shape) : '*';

    if (cached && cached.expiresAt > now) {
      if (shape && cached.shape !== '*' && cached.shape !== currentShape) {
        throw new IdempotencyConflictError(
          `idempotency_conflict: key was first used for ${cached.shape.replace('::', ' ')}; refusing new shape ${currentShape.replace('::', ' ')}`,
          '<redacted>',
          cached.shape,
          currentShape,
        );
      }
      // Move to back of Map insertion order so the front stays the LRU victim.
      this.cache.delete(hashed);
      this.cache.set(hashed, cached);
      return { result: cached.result as T, replayed: true };
    }

    const result = await fn();
    // The operation already ran: return its outcome, but never retry it or let
    // its late completion evict/overwrite entries from a replacement account.
    if (generation !== this.generation ||
        (profile !== undefined && profileGeneration !== (this.profileGenerations.get(profile) ?? 0))) {
      return { result, replayed: false };
    }
    if (scope && this.resolveScope) {
      try {
        const current = this.resolveScope(profile);
        if (current.key !== scope.key || current.revision !== scope.revision) {
          return { result, replayed: false };
        }
      } catch (error) {
        if (error instanceof CredentialChangePendingError) return { result, replayed: false };
        throw error;
      }
    }

    if (this.cache.size >= this.maxEntries) {
      const toRemove = Math.ceil(this.maxEntries * 0.1);
      let removed = 0;
      for (const [k, v] of this.cache.entries()) {
        if (removed >= toRemove) break;
        if (v.expiresAt <= now) {
          this.cache.delete(k);
          removed++;
        }
      }
      if (this.cache.size >= this.maxEntries) {
        const lruKey = this.cache.keys().next().value;
        if (lruKey) this.cache.delete(lruKey);
      }
    }

    this.cache.set(hashed, { result, expiresAt: now + this.ttlMs, shape: currentShape, profile });
    return { result, replayed: false };
  }

  /** Remove all cached entries that were stored under the given profile. */
  clearForProfile(profile: string): void {
    this.profileGenerations.set(profile, (this.profileGenerations.get(profile) ?? 0) + 1);
    for (const [k, v] of this.cache.entries()) {
      if (v.profile === profile) this.cache.delete(k);
    }
  }

  clear(): void {
    this.generation++;
    this.profileGenerations.clear();
    this.cache.clear();
  }

  size(): number {
    return this.cache.size;
  }
}

export const idempotencyCache = new IdempotencyCache(DEFAULT_TTL_MS, DEFAULT_MAX_ENTRIES, readCredentialScope);
