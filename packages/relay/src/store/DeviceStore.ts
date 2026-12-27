/**
 * Paired Macs: one-time pairing codes, device public keys and signature checks.
 */
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';
import type { DeviceView, PairDeviceBody, PairingCodeView } from '@relay/protocol/v2';
import { transaction, type Db } from '../db/database.js';
import { ulid } from '../ulid.js';
import { StoreError } from './RelayStore.js';

export const PAIRING_CODE_TTL_MS = 10 * 60_000;

interface DeviceRow {
  id: string;
  name: string;
  public_key: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export type SignatureCheck = 'ok' | 'unknown_device' | 'revoked' | 'bad_signature';

export class DeviceStore {
  constructor(
    private readonly db: Db,
    private readonly options: { now?: () => number } = {},
  ) {}

  /** A code like "K7QM-2XPA", valid once for 10 minutes. */
  createPairingCode(name?: string): PairingCodeView {
    const bytes = randomBytes(8);
    const raw = [...bytes].map((b) => CODE_ALPHABET[b & 31]).join('');
    const now = this.now();
    const expiresAt = now + PAIRING_CODE_TTL_MS;
    this.db
      .prepare('INSERT INTO pairing_codes (code_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(hashCode(raw), name ?? null, now, expiresAt);
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
  }

  /** Trades a pairing code for a new device. The code works once. */
  pair(body: PairDeviceBody): { deviceId: string } {
    let key: KeyObject;
    try {
      key = createPublicKey({ key: Buffer.from(body.publicKey, 'base64'), format: 'der', type: 'spki' });
    } catch {
      throw new StoreError('invalid', 'publicKey is not a base64 SPKI key');
    }
    if (key.asymmetricKeyType !== 'ed25519') throw new StoreError('invalid', 'publicKey must be an Ed25519 key');

    return transaction(this.db, () => {
      const now = this.now();
      const code = this.db
        .prepare('SELECT * FROM pairing_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?')
        .get(hashCode(normalizeCode(body.code)), now) as { code_hash: string; name: string | null } | undefined;
      if (!code) throw new StoreError('unauthorized', 'That pairing code is wrong, used or expired. Make a new one.');
      const deviceId = ulid(now);
      this.db
        .prepare('INSERT INTO devices (id, name, public_key, created_at) VALUES (?, ?, ?, ?)')
        .run(deviceId, code.name ?? body.name, body.publicKey, now);
      this.db.prepare('UPDATE pairing_codes SET used_at = ?, device_id = ? WHERE code_hash = ?').run(now, deviceId, code.code_hash);
      return { deviceId };
    });
  }

  /** Checks a daemon's signature over `message` with the key it paired with. */
  verify(deviceId: string, message: string, signatureBase64: string): SignatureCheck {
    const row = this.row(deviceId);
    if (!row) return 'unknown_device';
    if (row.revoked_at !== null) return 'revoked';
    try {
      const key = createPublicKey({ key: Buffer.from(row.public_key, 'base64'), format: 'der', type: 'spki' });
      return verify(null, Buffer.from(message), key, Buffer.from(signatureBase64, 'base64')) ? 'ok' : 'bad_signature';
    } catch {
      return 'bad_signature';
    }
  }

  touch(deviceId: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(this.now(), deviceId);
  }

  list(isOnline: (id: string) => boolean): DeviceView[] {
    const rows = this.db.prepare('SELECT * FROM devices ORDER BY created_at').all() as unknown as DeviceRow[];
    return rows.map((row) => view(row, isOnline(row.id)));
  }

  revoke(deviceId: string, isOnline: (id: string) => boolean): DeviceView {
    const row = this.db
      .prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? RETURNING *')
      .get(this.now(), deviceId) as unknown as DeviceRow | undefined;
    if (!row) throw new StoreError('not_found', `no device ${deviceId}`);
    return view(row, isOnline(row.id));
  }

  private row(id: string): DeviceRow | undefined {
    return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as unknown as DeviceRow | undefined;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** Uppercase, no separators, and Crockford's look-alikes (I/L -> 1, O -> 0). */
function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

function view(row: DeviceRow, online: boolean): DeviceView {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    online: online && row.revoked_at === null,
  };
}
