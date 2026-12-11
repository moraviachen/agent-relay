import type { SessionSummary } from '@relay/protocol';
import { usageWithWorkers } from '../../state/reducer';
import { useRelay, useSelectedSession } from '../../state/hooks';
import { formatTokens, formatUsd } from '../../lib/format';
import styles from './SessionContextBar.module.css';

/**
 * Thin bar under the chat header: which agent this is, its link to an
 * orchestrator or workers, and where the tokens went.
 */
export function SessionContextBar({ session }: { session: SessionSummary }) {
  const { state, client } = useRelay();
  const [, select] = useSelectedSession();
  const parent = session.parentId ? state.sessions[session.parentId] : undefined;
  const usage = usageWithWorkers(state, session.id);
  const total = usage.local + usage.remote;
  const localShare = total > 0 ? Math.round((usage.local / total) * 100) : 0;

  return (
    <div className={styles.bar}>
      <span className={styles.agent} data-local={session.backendIsLocal || undefined}>
        {session.backendLabel}
      </span>

      {parent ? (
        <button className={styles.link} onClick={() => select(parent.id)}>
          Worker for “{parent.title}”
        </button>
      ) : session.delegateTo ? (
        <span className={styles.note}>delegates routine work to local</span>
      ) : null}

      {session.autoAllow.length > 0 && (
        <span className={styles.rules} aria-label="Always allowed in this session">
          {session.autoAllow.map((rule) => (
            <span key={rule.id} className={styles.rule}>
              ✓ {rule.label}
              <button
                className={styles.ruleRemove}
                aria-label={`Stop auto-allowing ${rule.label}`}
                onClick={() => void client.removeAutoAllow(session.id, rule.id)}
              >
                ×
              </button>
            </span>
          ))}
        </span>
      )}

      {total > 0 && (
        <span className={styles.usage} title="Tokens used, including cached context">
          {usage.remote > 0 && (
            <>
              Claude {formatTokens(usage.remote)}
              {usage.costUsd > 0 && <span title="Estimated API-equivalent cost, not your plan's bill"> (~{formatUsd(usage.costUsd)})</span>}
            </>
          )}
          {usage.remote > 0 && usage.local > 0 && ' · '}
          {usage.local > 0 && <>Local {formatTokens(usage.local)}</>}
          {usage.remote > 0 && usage.local > 0 && <strong> · {localShare}% local</strong>}
        </span>
      )}
    </div>
  );
}
