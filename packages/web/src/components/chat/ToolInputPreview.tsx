import styles from './ToolInputPreview.module.css';

type Input = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' ? value : undefined);

/**
 * Shows what a tool is about to do in the most readable form we know.
 * Add a case here when a tool deserves a nicer view (e.g. a real diff viewer).
 */
export function ToolInputPreview({ toolName, input }: { toolName: string; input: unknown }) {
  const value = (input ?? {}) as Input;

  if (str(value.command)) {
    return (
      <div className={styles.block}>
        {str(value.description) && <div className={styles.caption}>{str(value.description)}</div>}
        <pre className={styles.code}>$ {str(value.command)}</pre>
      </div>
    );
  }

  if (toolName === 'Edit' && str(value.file_path)) {
    return (
      <div className={styles.block}>
        <div className={styles.file}>{str(value.file_path)}</div>
        <pre className={styles.code}>
          {lines(str(value.old_string)).map((line, i) => (
            <span key={`o${i}`} className={styles.removed}>
              - {line}
              {'\n'}
            </span>
          ))}
          {lines(str(value.new_string)).map((line, i) => (
            <span key={`n${i}`} className={styles.added}>
              + {line}
              {'\n'}
            </span>
          ))}
        </pre>
      </div>
    );
  }

  if (toolName === 'Write' && str(value.file_path)) {
    return (
      <div className={styles.block}>
        <div className={styles.file}>{str(value.file_path)} (new or overwritten)</div>
        <pre className={styles.code}>{clip(str(value.content) ?? '', 3000)}</pre>
      </div>
    );
  }

  const json = JSON.stringify(input, null, 2);
  if (!json || json === '{}') return null;
  return <pre className={styles.code}>{clip(json, 3000)}</pre>;
}

function lines(text: string | undefined): string[] {
  return text === undefined ? [] : clip(text, 3000).split('\n');
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}
