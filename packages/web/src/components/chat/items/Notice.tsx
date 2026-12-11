import type { NoticeItem } from '@relay/protocol';
import styles from './items.module.css';

export function Notice({ item }: { item: NoticeItem }) {
  return (
    <div className={styles.notice} data-level={item.level} role={item.level === 'error' ? 'alert' : undefined}>
      {item.text}
    </div>
  );
}
