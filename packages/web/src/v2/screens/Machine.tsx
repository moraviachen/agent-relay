import type { DeviceView, RoleChoices } from '@relay/protocol/v2';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { relativeTime } from '../../lib/time';
import { choosableAgents, defaultImplementer, sameRoles } from '../agents';
import { useStore } from '../store';
import styles from '../v2.module.css';
import { RolePicker } from './RolePicker';

/** One machine: its status, the agents it has, who plans / implements / reviews, and disconnect / revoke / delete. */
export function MachineScreen({ id, onBack }: { id: string; onBack: () => void }) {
  const { client } = useStore();
  const [device, setDevice] = useState<DeviceView>();
  const [roles, setRoles] = useState<RoleChoices>();
  const [localEnabled, setLocalEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    const found = (await client.devices()).find((d) => d.id === id);
    setDevice(found);
    return found;
  }, [client, id]);

  useEffect(() => {
    load().then(
      (found) => {
        if (found) {
          setRoles(found.settings.roles);
          setLocalEnabled(found.settings.localEnabled);
        }
      },
      (e: Error) => setError(e.message),
    );
    const timer = window.setInterval(() => void load().catch(() => undefined), 5_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const act = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      await action();
      await load();
      if (done) setMessage(done);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!device) {
    return (
      <article className={styles.stack}>
        <button className={styles.back} onClick={onBack}>
          ‹ Macs
        </button>
        <p className={styles.muted}>{error ?? 'Loading…'}</p>
      </article>
    );
  }

  const status = device.revokedAt
    ? 'Revoked'
    : device.pausedAt
      ? 'Disconnected from here'
      : device.online
        ? 'Online'
        : device.lastSeenAt
          ? `Offline · seen ${relativeTime(new Date(device.lastSeenAt).toISOString())}`
          : 'Never connected';
  const hasLocal = Boolean(device.agents?.some((a) => a.local));
  const agents = choosableAgents(device, localEnabled);
  const dirty = roles && (!sameRoles(roles, device.settings.roles) || localEnabled !== device.settings.localEnabled);

  return (
    <article className={styles.stack}>
      <button className={styles.back} onClick={onBack}>
        ‹ Macs
      </button>
      <header className={styles.jobHeader}>
        <h1 className={styles.title}>{device.name}</h1>
        <p className={styles.muted}>
          <span className={styles.liveDot} data-live={device.online} /> {status}
          {device.os ? ` · ${device.os}${device.arch ? ` (${device.arch})` : ''}` : ''}
        </p>
      </header>
      {error && <p className={styles.error}>{error}</p>}
      {message && <p className={styles.muted}>{message}</p>}

      {!device.revokedAt && (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>Agents</h2>
          {!device.agents && (
            <p className={styles.muted}>
              This machine hasn't said which agents it has. Update it (git pull, npm install, then restart the daemon) to choose agents here.
              Until then it uses its own defaults.
            </p>
          )}
          {device.agents && (
            <>
              <ul className={styles.agentList}>
                {device.agents.map((agent) => (
                  <li key={agent.id}>
                    <strong>{agent.label}</strong>
                    <span className={styles.muted}>
                      {agent.disabled
                        ? ' · switched off in daemon.json'
                        : agent.available
                          ? ` · ready${agent.version ? ` · ${agent.version}` : ''}`
                          : ` · unavailable${agent.reason ? `: ${agent.reason}` : ''}`}
                    </span>
                  </li>
                ))}
              </ul>
              {hasLocal && (
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={localEnabled}
                    onChange={(event) => {
                      const on = event.target.checked;
                      setLocalEnabled(on);
                      // Turning the local model off moves any role it had to Claude Code.
                      if (!on && roles) setRoles(withoutLocal(roles, device, defaultImplementer(device)));
                    }}
                  />
                  Use the local model on this machine
                </label>
              )}
              {roles && <RolePicker roles={roles} agents={agents} onChange={setRoles} />}
              {device.reportedAt && (
                <p className={styles.muted}>Checked {relativeTime(new Date(device.reportedAt).toISOString())}. New jobs use these; running jobs keep theirs.</p>
              )}
              <div className={styles.actions}>
                <Button
                  variant="primary"
                  disabled={busy || !dirty || !roles}
                  onClick={() => roles && void act(() => client.saveSettings(device.id, { roles, localEnabled }), 'Saved.')}
                >
                  Save
                </Button>
              </div>
            </>
          )}
        </section>
      )}

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Connection</h2>
        {!device.revokedAt && !device.pausedAt && (
          <>
            <p className={styles.muted}>
              Disconnect to stop it taking work for a while. It stays paired: reconnect any time, no code needed. Steps it's running start
              over when it's back.
            </p>
            <Button disabled={busy} onClick={() => void act(() => client.disconnectDevice(device.id), 'Disconnected.')}>
              Disconnect
            </Button>
          </>
        )}
        {!device.revokedAt && device.pausedAt && (
          <>
            <p className={styles.muted}>Disconnected. Reconnect and it's back within about 30 seconds, if it's running.</p>
            <Button variant="primary" disabled={busy} onClick={() => void act(() => client.reconnectDevice(device.id), 'Reconnecting…')}>
              Reconnect
            </Button>
          </>
        )}
        {!device.revokedAt && (
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              if (confirm(`Revoke ${device.name}? It's disconnected for good and has to connect again with a new code.`)) {
                void act(() => client.revoke(device.id), 'Revoked.');
              }
            }}
          >
            Revoke
          </Button>
        )}
        {device.revokedAt && (
          <>
            <p className={styles.muted}>Revoked. Delete it to remove it from this list; its projects and job history stay.</p>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => {
                if (confirm(`Delete ${device.name}?`)) {
                  void client.deleteDevice(device.id).then(onBack, (e: Error) => setError(e.message));
                }
              }}
            >
              Delete
            </Button>
          </>
        )}
      </section>
    </article>
  );
}

function withoutLocal(roles: RoleChoices, device: DeviceView, fallback: RoleChoices['implementer']): RoleChoices {
  const isLocal = (agent: string) => Boolean(device.agents?.find((a) => a.id === agent)?.local);
  return {
    planner: isLocal(roles.planner.agent) ? fallback : roles.planner,
    implementer: isLocal(roles.implementer.agent) ? fallback : roles.implementer,
    reviewer: isLocal(roles.reviewer.agent) ? fallback : roles.reviewer,
  };
}
