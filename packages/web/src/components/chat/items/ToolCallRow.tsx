import type { ToolCallItem } from '@relay/protocol';
import { ToolInputPreview } from '../ToolInputPreview';
import styles from './items.module.css';

const ICON: Record<ToolCallItem['status'], string> = { running: '◌', ok: '✓', error: '✕' };

/** Collapsed "Bash · npm test" row; tap to see input and output. */
export function ToolCallRow({ item }: { item: ToolCallItem }) {
  return (
    <details className={styles.tool} data-status={item.status}>
      <summary>
        <span className={styles.toolIcon} aria-label={item.status}>
          {ICON[item.status]}
        </span>
        <span className={styles.toolName}>{item.toolName}</span>
        <span className={styles.toolSummary}>{item.summary}</span>
      </summary>
      <div className={styles.toolBody}>
        <ToolInputPreview toolName={item.toolName} input={item.input} />
        {item.output && <pre className={styles.output}>{item.output}</pre>}
      </div>
    </details>
  );
}
