import type { DeviceView, RoleChoices } from '@relay/protocol/v2';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { changedRoles, choosableAgents, describeChoice, machineFor, ROLE_LABEL } from '../agents';
import { useStore } from '../store';
import styles from '../v2.module.css';
import { RolePicker } from './RolePicker';

const NEW_PROJECT = '__new__';

export function NewJobSheet({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const { state, client, loadProjects } = useStore();
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [projectId, setProjectId] = useState(state.projects.at(-1)?.id ?? NEW_PROJECT);
  const [name, setName] = useState('');
  const [path, setPath] = useState('~/Projects/');
  const [deviceId, setDeviceId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [autopilot, setAutopilot] = useState(false);
  const [editingAgents, setEditingAgents] = useState(false);
  const [roles, setRoles] = useState<RoleChoices>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const adding = projectId === NEW_PROJECT;

  useEffect(() => {
    client.devices().then((list) => setDevices(list.filter((d) => !d.revokedAt)), () => undefined);
  }, [client]);

  const project = state.projects.find((p) => p.id === projectId);
  const machine = adding ? (devices.find((d) => d.id === deviceId) ?? (devices.length === 1 ? devices[0] : undefined)) : machineFor(project, devices);
  const machineRoles = machine?.agents ? machine.settings.roles : undefined;

  // A different machine has different agents: start again from its settings.
  useEffect(() => {
    setRoles(machineRoles);
    setEditingAgents(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machine?.id, machineRoles && JSON.stringify(machineRoles)]);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      let id = projectId;
      if (adding) {
        const folderName = path.split('/').filter(Boolean).at(-1) || 'project';
        id = (await client.createProject(name.trim() || folderName, path.trim(), machine?.id)).id;
        await loadProjects();
      }
      const overrides = roles && machineRoles ? changedRoles(machineRoles, roles) : undefined;
      const job = await client.createJob(id, prompt.trim(), autopilot, overrides);
      onCreated(job.id);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div className={styles.sheet} role="dialog" aria-label="New job" onClick={(event) => event.stopPropagation()}>
        <h2 className={styles.sheetTitle}>New job</h2>
        <label className={styles.label}>
          Project
          <select className={styles.input} value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {state.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.path})
              </option>
            ))}
            <option value={NEW_PROJECT}>Add a project…</option>
          </select>
        </label>
        {adding && (
          <>
            <div className={styles.row2}>
              <label className={styles.label}>
                Folder on the machine
                <input className={styles.input} value={path} onChange={(event) => setPath(event.target.value)} />
              </label>
              <label className={styles.label}>
                Name
                <input className={styles.input} placeholder="optional" value={name} onChange={(event) => setName(event.target.value)} />
              </label>
            </div>
            {devices.length > 1 && (
              <label className={styles.label}>
                Machine
                <select className={styles.input} value={machine?.id ?? ''} onChange={(event) => setDeviceId(event.target.value)}>
                  <option value="" disabled>
                    Pick the machine it's on
                  </option>
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                      {d.online ? '' : ' (offline)'}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
        <label className={styles.label}>
          What should change?
          <textarea
            className={styles.textarea}
            rows={5}
            placeholder="e.g. Add a /health route that returns the app version, with a test"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
          />
        </label>

        {machine && roles && machineRoles && (
          <div className={styles.label}>
            Agents
            {!editingAgents ? (
              <div className={styles.agentsSummary}>
                {(['planner', 'implementer', 'reviewer'] as const).map((role) => (
                  <span key={role}>
                    <span className={styles.muted}>{ROLE_LABEL[role]}:</span> {describeChoice(roles[role], machine.agents)}
                  </span>
                ))}
                <Button size="s" variant="ghost" onClick={() => setEditingAgents(true)}>
                  Change for this job
                </Button>
              </div>
            ) : (
              <RolePicker roles={roles} agents={choosableAgents(machine, machine.settings.localEnabled)} onChange={setRoles} />
            )}
          </div>
        )}

        <label className={styles.check}>
          <input type="checkbox" checked={autopilot} onChange={(event) => setAutopilot(event.target.checked)} />
          Autopilot: start implementing without waiting for me to approve the plan
        </label>
        {error && <p className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || !prompt.trim() || (adding && (path.trim().length < 3 || (devices.length > 1 && !machine)))}
            onClick={submit}
          >
            {busy ? 'Starting…' : 'Start job'}
          </Button>
        </div>
      </div>
    </div>
  );
}
