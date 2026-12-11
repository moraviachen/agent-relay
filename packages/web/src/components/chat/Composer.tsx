import { useLayoutEffect, useRef, useState } from 'react';
import type { SessionStatus } from '@relay/protocol';
import { useRelay } from '../../state/hooks';
import styles from './Composer.module.css';

const PLACEHOLDER: Partial<Record<SessionStatus, string>> = {
  running: 'Agent is working… send a follow-up',
  awaiting_input: 'Answer the approval above first',
  stopped: 'Send a message to resume this session',
};

const isTouch = () => window.matchMedia('(pointer: coarse)').matches;

export function Composer({ sessionId, status }: { sessionId: string; status: SessionStatus }) {
  const { client } = useRelay();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const textarea = useRef<HTMLTextAreaElement>(null);

  // Grow with content up to ~6 lines.
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  const blocked = status === 'awaiting_input';
  const canSend = text.trim().length > 0 && !sending && !blocked;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(undefined);
    try {
      await client.sendMessage(sessionId, text.trim());
      setText('');
    } catch {
      // Keep the draft; never auto-resend.
      setError('Not sent. Check the connection and try again.');
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className={styles.composer}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <textarea
        ref={textarea}
        className={styles.input}
        value={text}
        rows={1}
        placeholder={PLACEHOLDER[status] ?? 'Tell the agent what to do next'}
        disabled={blocked}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // Desktop: Enter sends, Shift+Enter adds a line. Phones: the Send button sends.
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !isTouch()) {
            event.preventDefault();
            void send();
          }
        }}
        aria-label="Message"
      />
      <button type="submit" className={styles.send} disabled={!canSend} aria-label="Send">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
          <path d="M12 19V5M5 12l7-7 7 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {error && <p className={styles.error}>{error}</p>}
    </form>
  );
}
