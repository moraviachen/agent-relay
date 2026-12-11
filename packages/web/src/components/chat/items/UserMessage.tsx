import type { UserMessageItem } from '@relay/protocol';
import styles from './items.module.css';

export function UserMessage({ item }: { item: UserMessageItem }) {
  return <div className={styles.user}>{item.text}</div>;
}
