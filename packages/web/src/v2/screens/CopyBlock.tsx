import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import styles from '../v2.module.css';

/** A command to paste in Terminal, with a Copy button. */
export function CopyBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={styles.copy}>
      <pre className={styles.pre}>{text}</pre>
      <Button
        size="s"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          } catch {
            // No clipboard access (e.g. plain http): the text is still selectable.
          }
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}
