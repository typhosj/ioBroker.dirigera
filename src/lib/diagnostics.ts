import { isRecord } from './mapping';

/**
 * Key as compared below: lower case without `_` and `-`, so `SetupCode`, `setup_code` and
 * `setupCode` are the same key.
 *
 * @param key Object key from the hub answer.
 */
function normal(key: string): string {
    return key.toLowerCase().replace(/[_-]/g, '');
}

/** Keys removed at every depth (normalized): personal data, location, media, consents. */
const REMOVED = new Set(
    [
        'users',
        'user',
        'coordinates',
        'nextSunSet',
        'nextSunRise',
        'timezone',
        'countryCode',
        'backendCountryCode',
        'backendRegion',
        'userConsents',
        'music',
        'playbackAudio',
        'playItem',
        'nextPlayItem',
        'playlist',
        'playlists',
    ].map(normal),
);

/**
 * Normalized keys that look like a secret or an identifier, removed even under a name no firmware
 * has used yet: Matter pairing data (`setupCode`, `qrCode`, `manualPairingCode`), tokens,
 * serial numbers, network and account data.
 */
const SECRET_KEY =
    /setup|qr|pairing|passcode|password|secret|token|serial|ssid|wifi|macaddress|email|latitude|longitude/;

/** Matter onboarding payloads start with `MT:`; such a value is removed under any key. */
const MATTER_PAYLOAD = /^\s*MT:/i;

function removed(key: string, value: unknown): boolean {
    const n = normal(key);
    return REMOVED.has(n) || SECRET_KEY.test(n) || (typeof value === 'string' && MATTER_PAYLOAD.test(value));
}

/** Name keys replaced by aliases (normalized): user-given names and labels. */
const NAMES = new Set(['customName', 'name', 'title', 'switchLabel'].map(normal));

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
            if (removed(key, child)) {
                continue;
            }
            // defineProperty: a key `__proto__` must stay an own property, not replace the prototype.
            Object.defineProperty(out, key, {
                value:
                    NAMES.has(normal(key)) && typeof child === 'string'
                        ? alias(own, child)
                        : walk(child, PREFIX_BY_KEY[key] ?? own),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        return out;
    };
    return walk(raw, 'name');
}
