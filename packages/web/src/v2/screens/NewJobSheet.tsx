import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import { useStore } from '../store';
import styles from '../v2.module.css';

const NEW_PROJECT = '__new__';

export function NewJobSheet({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const { state, client, loadProjects } = useStore();
  const [projectId, setProjectId] = useState(state.projects.at(-1)?.id ?? NEW_PROJECT);
  const [name, setName] = useState('');
  const [path, setPath] = useState('~/Projects/');
  const [prompt, setPrompt] = useState('');
  const [autopilot, setAutopilot] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const adding = projectId === NEW_PROJECT;

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      let id = projectId;
      if (adding) {
        id = (await client.createProject(name.trim() || path.split('/').filter(Boolean).at(-1) || 'project', path.trim())).id;
        await loadProjects();
      }
      const job = await client.createJob(id, prompt.trim(), autopilot);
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
            {state.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name} ({project.path})
              </option>
            ))}
            <option value={NEW_PROJECT}>Add a project…</option>
          </select>
        </label>
        {adding && (
          <div className={styles.row2}>
            <label className={styles.label}>
              Folder on the Mac
              <input className={styles.input} value={path} onChange={(event) => setPath(event.target.value)} />
            </label>
            <label className={styles.label}>
              Name
              <input className={styles.input} placeholder="optional" value={name} onChange={(event) => setName(event.target.value)} />
            </label>
          </div>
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
        <label className={styles.check}>
          <input type="checkbox" checked={autopilot} onChange={(event) => setAutopilot(event.target.checked)} />
          Autopilot: start implementing without waiting for me to approve the plan
        </label>
        {error && <p className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || !prompt.trim() || (adding && path.trim().length < 3)} onClick={submit}>
            {busy ? 'Starting…' : 'Start job'}
          </Button>
        </div>
      </div>
    </div>
  );
}
