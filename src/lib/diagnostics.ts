import { isRecord } from './mapping';

/** Keys removed at every depth: secrets, personal data, location. */
const REMOVED = new Set([
    'setupCode',
    'qrCode',
    'serialNumber',
    'users',
    'user',
    'email',
    'coordinates',
    'nextSunSet',
    'nextSunRise',
    'music',
    'accessToken',
    'access_token',
]);

/** Name keys replaced by aliases. */
const NAMES = new Set(['customName', 'name']);

/** Alias prefix for names found below these keys. */
const PREFIX_BY_KEY: Record<string, string> = {
    room: 'room',
    rooms: 'room',
    scenes: 'scene',
    deviceSet: 'set',
    deviceSets: 'set',
};

/**
 * Copy of a hub answer that is safe to attach to a public issue: no secrets, no personal data,
 * every name replaced by `<prefix>-<n>` (the same name under the same prefix gets the same alias).
 *
 * @param raw Parsed hub answer; untrusted.
 */
export function sanitizeHome(raw: unknown): unknown {
    const counters = new Map<string, number>();
    const aliases = new Map<string, string>();
    const alias = (prefix: string, original: string): string => {
        const key = `${prefix}\u0000${original}`;
        let found = aliases.get(key);
        if (found === undefined) {
            const n = (counters.get(prefix) ?? 0) + 1;
            counters.set(prefix, n);
            found = `${prefix}-${n}`;
            aliases.set(key, found);
        }
        return found;
    };
    const walk = (value: unknown, prefix: string): unknown => {
        if (Array.isArray(value)) {
            return value.map(item => walk(item, prefix));
        }
        if (!isRecord(value)) {
            return value;
        }
        const own = typeof value.deviceType === 'string' ? value.deviceType : prefix;
        const out: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value)) {
            if (REMOVED.has(key)) {
                continue;
            }
            out[key] =
                NAMES.has(key) && typeof child === 'string'
                    ? alias(own, child)
                    : walk(child, PREFIX_BY_KEY[key] ?? own);
        }
        return out;
    };
    return walk(raw, 'name');
}
