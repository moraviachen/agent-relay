import type { ApprovalItem } from '@relay/protocol';
import styles from './items.module.css';

const LABEL: Record<ApprovalItem['status'], string> = {
  pending: 'Waiting for you below',
  allowed: 'Allowed',
  denied: 'Denied',
  cancelled: 'Cancelled',
};

/** In-transcript record of an approval. Pending ones are answered in the dock. */
export function ApprovalRecord({ item }: { item: ApprovalItem }) {
  return (
    <div className={styles.approvalRecord} data-status={item.status}>
      <span className={styles.approvalLabel}>{item.autoAllowed ? 'Auto-allowed' : LABEL[item.status]}</span>
      <span className={styles.toolName}>{item.toolName}</span>
      <span className={styles.toolSummary}>{item.summary}</span>
    </div>
  );
}
