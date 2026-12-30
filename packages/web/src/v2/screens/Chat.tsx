import type { ChatMessageView, DeviceView } from '@relay/protocol/v2';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from '../../components/ui/Button';
import items from '../../components/chat/items/items.module.css';
import { chatSubtitle, pendingLabel } from '../chats';
import { messagesOf } from '../state';
import { useStore } from '../store';
import styles from '../v2.module.css';

/** One chat: the conversation, replies streaming in, and a box to send the next message. */
export function ChatScreen({ id, onBack }: { id: string; onBack: () => void }) {
  const { state, client, dispatch, loadChat } = useStore();
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [missing, setMissing] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const chat = state.chats[id];
  const messages = messagesOf(state, id);
  const device = devices.find((d) => d.id === chat?.deviceId);
  const end = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const stuckToBottom = useRef(true);

  useEffect(() => {
    loadChat(id).catch(() => setMissing(true));
    client.devices().then(setDevices, () => undefined);
  }, [id, client, loadChat]);

  // Follow the reply as it streams, unless you've scrolled up to read.
  useEffect(() => {
    const onScroll = () => {
      stuckToBottom.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const last = messages.at(-1);
  useLayoutEffect(() => {
    if (stuckToBottom.current) end.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, last?.text, last?.state]);

  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  if (!chat) {
    return (
      <div className={styles.stack}>
        <button className={styles.back} onClick={onBack}>
          ‹ Chats
        </button>
        <p className={styles.muted}>{missing ? 'This chat was deleted.' : 'Loading…'}</p>
      </div>
    );
  }

  const send = async () => {
    const body = text.trim();
    if (!body || chat.busy || sending) return;
    setSending(true);
    setError(undefined);
    try {
      dispatch({ type: 'chat', chat: await client.sendChat(id, body) });
      setText('');
      stuckToBottom.current = true;
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  const retry = async (message: ChatMessageView) => {
    setError(undefined);
    try {
      dispatch({ type: 'chat', chat: await client.retryChat(id, message.id) });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async () => {
    if (!window.confirm('Delete this chat?')) return;
    try {
      await client.deleteChat(id);
      dispatch({ type: 'chatDeleted', id });
      onBack();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className={styles.chat}>
      <div className={styles.chatHeader}>
        <button className={styles.back} onClick={onBack}>
          ‹ Chats
        </button>
        <Button size="s" variant="ghost" onClick={remove}>
          Delete
        </Button>
      </div>
      <p className={styles.chatWho}>{chatSubtitle(chat, devices)} · no project, no tools</p>
      <div className={styles.messages}>
        {messages.map((message) =>
          message.role === 'user' ? (
            <div key={message.id} className={items.user} data-chat-user>
              {message.text}
            </div>
          ) : (
            <Reply key={message.id} message={message} pending={pendingLabel(message, device)} onRetry={() => void retry(message)} />
          ),
        )}
        <div ref={end} />
      </div>
      <div className={styles.composer}>
        {error && <p className={styles.error}>{error}</p>}
        <div className={styles.composerRow}>
          <textarea
            ref={textarea}
            className={styles.textarea}
            rows={1}
            aria-label="Message"
            placeholder={chat.busy ? 'Waiting for the reply…' : 'Message'}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !window.matchMedia('(pointer: coarse)').matches) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <Button variant="primary" disabled={!text.trim() || chat.busy || sending || !chat.deviceId} onClick={send}>
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}

const Reply = memo(function Reply({ message, pending, onRetry }: { message: ChatMessageView; pending?: string; onRetry: () => void }) {
  const streaming = message.state === 'running' && Boolean(message.text);
  return (
    <div className={styles.reply}>
      {message.text && (
        <div className={items.assistant} data-streaming={streaming || undefined}>
          <Markdown
            remarkPlugins={[remarkGfm]}
            components={{
              // Agent output is untrusted: open links safely and never load remote images.
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              ),
              img: ({ alt }) => <span className={items.imagePlaceholder}>[image: {alt || 'not loaded'}]</span>,
            }}
          >
            {message.text}
          </Markdown>
          {streaming && <span className={items.caret} aria-hidden />}
        </div>
      )}
      {pending && <p className={styles.muted}>{pending}</p>}
      {(message.state === 'failed' || message.state === 'cancelled') && (
        <div className={styles.replyError}>
          <span>{message.error ?? 'Stopped.'}</span>
          <Button size="s" variant="ghost" onClick={onRetry}>
            Send again
          </Button>
        </div>
      )}
      {message.state === 'done' && message.usage && message.usage.costUsd > 0 && (
        <span className={styles.replyMeta}>${message.usage.costUsd.toFixed(3)}</span>
      )}
    </div>
  );
});
