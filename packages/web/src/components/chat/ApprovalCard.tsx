import { useState } from 'react';
import type { ApprovalDecision, ApprovalItem, RememberScope } from '@relay/protocol';
import { ApiError } from '../../api/client';
import { useRelay } from '../../state/hooks';
import { Button } from '../ui/Button';
import { ToolInputPreview } from './ToolInputPreview';
import styles from './ApprovalCard.module.css';

/** Mirrors the server's rule: a simple command is one program with no chaining or redirects. */
function simpleProgram(input: unknown): string | undefined {
  const command = (input as { command?: unknown } | undefined)?.command;
  if (typeof command !== 'string' || !command.trim() || /[;&|`<>\n]|\$\(/.test(command)) return undefined;
  return command.trim().split(/\s+/)[0];
}

/** A pending permission request, pinned above the composer until answered. */
export function ApprovalCard({ sessionId, item }: { sessionId: string; item: ApprovalItem }) {
  const { client } = useRelay();
  const [sending, setSending] = useState<string>();
  const [error, setError] = useState<string>();
  const program = item.toolName === 'Bash' ? simpleProgram(item.input) : undefined;

  const decide = async (decision: ApprovalDecision, remember?: RememberScope) => {
    setSending(`${decision}:${remember ?? ''}`);
    setError(undefined);
    try {
      await client.decide(sessionId, item.id, decision, remember);
      // The server broadcasts the new status; this card disappears on its own.
    } catch (err) {
      setSending(undefined);
      setError(
        err instanceof ApiError && err.status === 409
          ? 'This request is no longer pending.'
          : 'Could not reach your Mac. Nothing was sent twice; try again.',
      );
    }
  };

  const busy = sending !== undefined;
  return (
    <article className={styles.card} aria-label={`Approval needed: ${item.toolName}`}>
      <header className={styles.header}>
        <span className={styles.badge}>Approval needed</span>
        <span className={styles.tool}>{item.toolName}</span>
      </header>
      <div className={styles.body}>
        <ToolInputPreview toolName={item.toolName} input={item.input} />
      </div>
      {error && <p className={styles.error}>{error}</p>}
      <div className={styles.actions}>
        <Button variant="danger" disabled={busy} onClick={() => void decide('deny')}>
          {sending === 'deny:' ? 'Denying…' : 'Deny'}
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void decide('allow')}>
          {sending === 'allow:' ? 'Allowing…' : 'Allow once'}
        </Button>
      </div>
      <div className={styles.always} role="group" aria-label="Allow for the rest of this session">
        <span className={styles.alwaysLabel}>For this session:</span>
        {program && (
          <button className={styles.alwaysButton} disabled={busy} onClick={() => void decide('allow', 'command')}>
            Always allow <code>{program} …</code>
          </button>
        )}
        <button className={styles.alwaysButton} disabled={busy} onClick={() => void decide('allow', 'tool')}>
          Allow all {item.toolName}
        </button>
      </div>
    </article>
  );
}
