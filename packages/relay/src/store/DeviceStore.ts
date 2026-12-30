/**
 * Paired Macs: one-time pairing codes, device public keys and signature checks.
 */
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';
import {
  CONNECT_SIGNATURE_PREFIX,
  type Capabilities,
  type MachineSettingsBody,
  type MachineSettingsView,
  type ConnectRequestView,
  type DeviceView,
  type PairDeviceBody,
  type PairingCodeView,
  type PollConnectBody,
  type PollConnectView,
  type StartConnectBody,
} from '@relay/protocol/v2';
import { transaction, type Db } from '../db/database.js';
import { ulid } from '../ulid.js';
import { machineAgents, saveCapabilities, saveSettings } from './machines.js';
import { StoreError } from './RelayStore.js';

export const PAIRING_CODE_TTL_MS = 10 * 60_000;
export const CONNECT_TTL_MS = 10 * 60_000;
/** How far a poll's timestamp may be from the relay's clock. */
export const CONNECT_CLOCK_SKEW_MS = 5 * 60_000;
/** At most this many machines may be waiting at once (the start call needs no sign-in). */
export const MAX_OPEN_CONNECT_REQUESTS = 20;

interface ConnectRow {
  id: string;
  code_hash: string;
  public_key: string;
  name: string;
  os: string | null;
  arch: string | null;
  status: 'pending' | 'approved' | 'denied';
  created_at: number;
  expires_at: number;
  device_id: string | null;
}

interface DeviceRow {
  id: string;
  name: string;
  public_key: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  paused_at: number | null;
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
    const raw = newCode();
    const now = this.now();
    const expiresAt = now + PAIRING_CODE_TTL_MS;
    this.db
      .prepare('INSERT INTO pairing_codes (code_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(hashCode(raw), name ?? null, now, expiresAt);
    return { code: formatCode(raw), expiresAt };
  }

  /** Trades a pairing code for a new device. The code works once. */
  pair(body: PairDeviceBody): { deviceId: string } {
    checkPublicKey(body.publicKey);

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

  // --- Connecting without a code ---------------------------------------------------

  /** A machine asks to connect. Returns the code it should show; only its hash is kept. */
  startConnect(body: StartConnectBody): { requestId: string; code: string; expiresAt: number } {
    checkPublicKey(body.publicKey);
    return transaction(this.db, () => {
      const now = this.now();
      const open = this.db
        .prepare("SELECT COUNT(*) AS n FROM connect_requests WHERE status = 'pending' AND expires_at > ?")
        .get(now) as { n: number };
      if (open.n >= MAX_OPEN_CONNECT_REQUESTS) {
        throw new StoreError('conflict', 'Too many machines are waiting to connect. Try again in a few minutes.');
      }
      const id = ulid(now);
      const raw = newCode();
      const expiresAt = now + CONNECT_TTL_MS;
      this.db
        .prepare(
          'INSERT INTO connect_requests (id, code_hash, public_key, name, os, arch, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, hashCode(raw), body.publicKey, body.name, body.os ?? null, body.arch ?? null, now, expiresAt);
      return { requestId: id, code: formatCode(raw), expiresAt };
    });
  }

  /** The request behind a code someone typed (or opened from the machine's link). */
  lookupConnect(code: string): ConnectRequestView {
    const row = this.db.prepare('SELECT * FROM connect_requests WHERE code_hash = ?').get(hashCode(normalizeCode(code))) as
      | ConnectRow
      | undefined;
    if (!row) throw new StoreError('not_found', 'No machine is waiting with that code. Check it, or run connect again.');
    return this.connectView(row);
  }

  /** Machines still waiting for an answer, newest first. */
  openConnectRequests(): ConnectRequestView[] {
    const rows = this.db
      .prepare("SELECT * FROM connect_requests WHERE status = 'pending' AND expires_at > ? ORDER BY created_at DESC")
      .all(this.now()) as unknown as ConnectRow[];
    return rows.map((row) => this.connectView(row));
  }

  /** Allows a waiting machine: it becomes a device with the key it asked with. */
  approveConnect(id: string, decidedBy: string, name?: string): ConnectRequestView {
    return transaction(this.db, () => {
      const row = this.openConnectRow(id);
      const now = this.now();
      const deviceId = ulid(now);
      this.db
        .prepare('INSERT INTO devices (id, name, public_key, created_at) VALUES (?, ?, ?, ?)')
        .run(deviceId, name ?? row.name, row.public_key, now);
      const updated = this.db
        .prepare(
          "UPDATE connect_requests SET status = 'approved', decided_at = ?, decided_by = ?, device_id = ? WHERE id = ? RETURNING *",
        )
        .get(now, decidedBy, deviceId, row.id) as unknown as ConnectRow;
      return this.connectView(updated);
    });
  }

  denyConnect(id: string, decidedBy: string): ConnectRequestView {
    return transaction(this.db, () => {
      const row = this.openConnectRow(id);
      const updated = this.db
        .prepare("UPDATE connect_requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE id = ? RETURNING *")
        .get(this.now(), decidedBy, row.id) as unknown as ConnectRow;
      return this.connectView(updated);
    });
  }

  /** The machine asks for its answer, signing with the key it asked with. */
  pollConnect(body: PollConnectBody): PollConnectView {
    const row = this.db.prepare('SELECT * FROM connect_requests WHERE id = ?').get(body.requestId) as ConnectRow | undefined;
    // Same answer for "no such request" and "bad signature": don't confirm which ids exist.
    const refuse = () => new StoreError('unauthorized', 'Unknown request or bad signature');
    if (!row) throw refuse();
    if (Math.abs(this.now() - body.timestamp) > CONNECT_CLOCK_SKEW_MS) {
      throw new StoreError('unauthorized', "This machine's clock is more than 5 minutes off. Fix the time and try again.");
    }
    const message = `${CONNECT_SIGNATURE_PREFIX}${body.requestId}:${body.timestamp}`;
    if (!verifyWith(row.public_key, message, body.signature)) throw refuse();
    const view = this.connectView(row);
    if (view.status === 'approved') return { status: 'approved', deviceId: view.deviceId! };
    return { status: view.status };
  }

  private openConnectRow(id: string): ConnectRow {
    const row = this.db.prepare('SELECT * FROM connect_requests WHERE id = ?').get(id) as ConnectRow | undefined;
    if (!row) throw new StoreError('not_found', `no connect request ${id}`);
    if (row.status !== 'pending') throw new StoreError('conflict', `This request was already ${row.status}.`);
    if (row.expires_at <= this.now()) throw new StoreError('conflict', 'This request expired. Run connect again on the machine.');
    return row;
  }

  private connectView(row: ConnectRow): ConnectRequestView {
    const expired = row.status === 'pending' && row.expires_at <= this.now();
    return {
      id: row.id,
      name: row.name,
      os: row.os,
      arch: row.arch,
      status: expired ? 'expired' : row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      deviceId: row.device_id,
    };
  }

  /** Checks a daemon's signature over `message` with the key it paired with. */
  verify(deviceId: string, message: string, signatureBase64: string): SignatureCheck {
    const row = this.row(deviceId);
    if (!row) return 'unknown_device';
    if (row.revoked_at !== null) return 'revoked';
    return verifyWith(row.public_key, message, signatureBase64) ? 'ok' : 'bad_signature';
  }

  touch(deviceId: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(this.now(), deviceId);
  }

  list(isOnline: (id: string) => boolean): DeviceView[] {
    const rows = this.db.prepare('SELECT * FROM devices ORDER BY created_at').all() as unknown as DeviceRow[];
    return rows.map((row) => this.view(row, isOnline(row.id)));
  }

  revoke(deviceId: string, isOnline: (id: string) => boolean): DeviceView {
    const row = this.db
      .prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? RETURNING *')
      .get(this.now(), deviceId) as unknown as DeviceRow | undefined;
    if (!row) throw new StoreError('not_found', `no device ${deviceId}`);
    return this.view(row, isOnline(row.id));
  }

  /** What agents a machine has, as it reported them on its last connect. */
  setCapabilities(deviceId: string, capabilities: Capabilities): void {
    saveCapabilities(this.db, deviceId, capabilities, this.now());
  }

  saveSettings(deviceId: string, body: MachineSettingsBody): MachineSettingsView {
    const row = this.row(deviceId);
    if (!row) throw new StoreError('not_found', `no device ${deviceId}`);
    if (row.revoked_at !== null) throw new StoreError('conflict', 'This machine was revoked.');
    return saveSettings(this.db, deviceId, body, this.now());
  }

  /** Disconnect from the app: the machine stays paired but is turned away until reconnected. */
  pause(deviceId: string, isOnline: (id: string) => boolean): DeviceView {
    const row = this.db
      .prepare('UPDATE devices SET paused_at = COALESCE(paused_at, ?) WHERE id = ? AND revoked_at IS NULL RETURNING *')
      .get(this.now(), deviceId) as unknown as DeviceRow | undefined;
    if (!row) throw this.missingOrRevoked(deviceId);
    return this.view(row, isOnline(row.id));
  }

  resume(deviceId: string, isOnline: (id: string) => boolean): DeviceView {
    const row = this.db
      .prepare('UPDATE devices SET paused_at = NULL WHERE id = ? AND revoked_at IS NULL RETURNING *')
      .get(deviceId) as unknown as DeviceRow | undefined;
    if (!row) throw this.missingOrRevoked(deviceId);
    return this.view(row, isOnline(row.id));
  }

  isPaused(deviceId: string): boolean {
    return (this.row(deviceId)?.paused_at ?? null) !== null;
  }

  /**
   * Removes a revoked machine for good. Its projects stay, no longer tied to a
   * machine; its jobs' history stays.
   */
  delete(deviceId: string): void {
    transaction(this.db, () => {
      const row = this.row(deviceId);
      if (!row) throw new StoreError('not_found', `no device ${deviceId}`);
      if (row.revoked_at === null) throw new StoreError('conflict', 'Revoke the machine before deleting it.');
      this.db.prepare('UPDATE projects SET device_id = NULL WHERE device_id = ?').run(deviceId);
      this.db.prepare('UPDATE chats SET device_id = NULL WHERE device_id = ?').run(deviceId);
      this.db.prepare('UPDATE pairing_codes SET device_id = NULL WHERE device_id = ?').run(deviceId);
      this.db.prepare('UPDATE connect_requests SET device_id = NULL WHERE device_id = ?').run(deviceId);
      this.db.prepare('DELETE FROM machine_settings WHERE device_id = ?').run(deviceId);
      this.db.prepare('DELETE FROM inbox WHERE device_id = ?').run(deviceId);
      this.db.prepare('DELETE FROM devices WHERE id = ?').run(deviceId);
    });
  }

  private missingOrRevoked(deviceId: string): StoreError {
    return this.row(deviceId)
      ? new StoreError('conflict', 'This machine was revoked.')
      : new StoreError('not_found', `no device ${deviceId}`);
  }

  /** A paired, not revoked machine, for checks like "does this project's machine exist?". */
  requireActive(deviceId: string): void {
    const row = this.row(deviceId);
    if (!row) throw new StoreError('not_found', `no device ${deviceId}`);
    if (row.revoked_at !== null) throw new StoreError('conflict', 'This machine was revoked.');
  }

  private view(row: DeviceRow, online: boolean): DeviceView {
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at,
      pausedAt: row.paused_at,
      online: online && row.revoked_at === null && row.paused_at === null,
      ...machineAgents(this.db, row.id),
    };
  }

  private row(id: string): DeviceRow | undefined {
    return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as unknown as DeviceRow | undefined;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function newCode(): string {
  return [...randomBytes(8)].map((b) => CODE_ALPHABET[b & 31]).join('');
}

function formatCode(raw: string): string {
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function checkPublicKey(publicKeyBase64: string): void {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw new StoreError('invalid', 'publicKey is not a base64 SPKI key');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new StoreError('invalid', 'publicKey must be an Ed25519 key');
}

function verifyWith(publicKeyBase64: string, message: string, signatureBase64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(message), key, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

/** Uppercase, no separators, and Crockford's look-alikes (I/L -> 1, O -> 0). */
function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

