import { memo } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AssistantMessageItem } from '@relay/protocol';
import styles from './items.module.css';

export const AssistantMessage = memo(function AssistantMessage({ item }: { item: AssistantMessageItem }) {
  return (
    <div className={styles.assistant} data-streaming={item.streaming || undefined}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          // Agent output is untrusted: open links safely and never load remote images.
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
          img: ({ alt }) => <span className={styles.imagePlaceholder}>[image: {alt || 'not loaded'}]</span>,
        }}
      >
        {item.text}
      </Markdown>
      {item.streaming && <span className={styles.caret} aria-hidden />}
    </div>
  );
});
