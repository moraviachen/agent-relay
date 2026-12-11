import { useEffect, useState } from 'react';
import type { BackendInfo } from '@relay/protocol';
import { ApiError } from '../../api/client';
import { useRelay } from '../../state/hooks';
import { Button } from '../ui/Button';
import styles from './NewSessionSheet.module.css';

interface Props {
  onClose(): void;
  onCreated(sessionId: string): void;
}

/** Bottom sheet on phones, centered dialog on desktop. */
export function NewSessionSheet({ onClose, onCreated }: Props) {
  const { client, info } = useRelay();
  const [backends, setBackends] = useState<BackendInfo[]>();
  const [backend, setBackend] = useState('');
  const [workdir, setWorkdir] = useState('');
  const [prompt, setPrompt] = useState('');
  const [delegate, setDelegate] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [missingFolder, setMissingFolder] = useState(false);

  useEffect(() => {
    void client.backends().then((list) => {
      setBackends(list);
      setBackend(list.find((b) => b.available)?.id ?? '');
    });
  }, [client]);

  useEffect(() => {
    if (info && !workdir) setWorkdir(info.defaultWorkdir);
  }, [info, workdir]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const submit = async (createWorkdir = false) => {
    setBusy(true);
    setError(undefined);
    setMissingFolder(false);
    try {
      const worker = backends?.find((b) => b.id === backend)?.delegationWorker;
      const detail = await client.createSession({
        backend,
        workdir,
        prompt: prompt.trim() || undefined,
        delegate: Boolean(worker?.available && delegate),
        createWorkdir,
      });
      onCreated(detail.session.id);
    } catch (err) {
      setMissingFolder(err instanceof ApiError && err.code === 'workdir_missing');
      setError(err instanceof Error ? err.message : 'Could not start the session');
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <form
        className={styles.sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.grabber} aria-hidden />
        <h2 id="new-session-title">New session</h2>

        <fieldset className={styles.field}>
          <legend>Agent</legend>
          <div className={styles.options}>
            {backends?.map((b) => (
              <label key={b.id} className={styles.option} data-disabled={!b.available || undefined}>
                <input
                  type="radio"
                  name="backend"
                  value={b.id}
                  checked={backend === b.id}
                  disabled={!b.available}
                  onChange={() => setBackend(b.id)}
                />
                <span>
                  <strong>
                    {b.label}
                    {b.isLocal && b.id !== 'mock' && <em className={styles.free}>Free</em>}
                  </strong>
                  <small>{b.available ? b.description : b.unavailableReason}</small>
                </span>
              </label>
            )) ?? <small>Loading…</small>}
          </div>
        </fieldset>

        {(() => {
          const worker = backends?.find((b) => b.id === backend)?.delegationWorker;
          if (!worker) return null;
          return (
            <label className={styles.toggle} data-disabled={!worker.available || undefined}>
              <input
                type="checkbox"
                checked={worker.available && delegate}
                disabled={!worker.available}
                onChange={(event) => setDelegate(event.target.checked)}
              />
              <span>
                <strong>Delegate routine work to {worker.label}</strong>
                <small>
                  {worker.available
                    ? 'Claude briefs the local model and reviews its changes, to save usage.'
                    : 'Unavailable: start Ollama and pull the model, then reopen this sheet.'}
                </small>
              </span>
            </label>
          );
        })()}

        <label className={styles.field}>
          <span>Folder on your Mac</span>
          <input
            value={workdir}
            placeholder="~/Projects/my-app"
            onChange={(event) => {
              setWorkdir(event.target.value);
              setMissingFolder(false);
            }}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className={styles.input}
          />
        </label>

        <label className={styles.field}>
          <span>First instruction (optional)</span>
          <textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            rows={3}
            placeholder="e.g. Fix the failing tests in src/api and open a draft PR"
            className={styles.input}
          />
        </label>

        {error && (
          <div className={styles.errorBox}>
            <p className={styles.error}>{error}</p>
            {missingFolder && (
              <Button variant="secondary" size="s" disabled={busy} onClick={() => void submit(true)}>
                Create this folder and start
              </Button>
            )}
          </div>
        )}

        <div className={styles.actions}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!backend || busy}>
            {busy ? 'Starting…' : 'Start'}
          </Button>
        </div>
      </form>
    </div>
  );
}
