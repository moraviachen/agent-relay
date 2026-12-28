import type { JobView } from '@relay/protocol/v2';
import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import { relativeTime } from '../../lib/time';
import { jobList, NEEDS_YOU, STATE_LABEL, tone } from '../state';
import { useStore } from '../store';
import styles from '../v2.module.css';
import { NewJobSheet } from './NewJobSheet';

export function JobList({ onOpen }: { onOpen: (id: string) => void }) {
  const { state } = useStore();
  const [creating, setCreating] = useState(false);
  const jobs = jobList(state);
  const projectName = (id: string) => state.projects.find((p) => p.id === id)?.name ?? '';
  const waiting = jobs.filter((job) => NEEDS_YOU.includes(job.state));
  const rest = jobs.filter((job) => !NEEDS_YOU.includes(job.state));

  return (
    <>
      <div className={styles.toolbar}>
        <h1 className={styles.title}>Jobs</h1>
        <Button variant="primary" onClick={() => setCreating(true)}>
          New job
        </Button>
      </div>
      {jobs.length === 0 && (
        <div className={styles.empty}>
          <p>No jobs yet.</p>
          <p className={styles.muted}>Describe a change; Claude plans it, you approve, the local model does it, Claude reviews it.</p>
        </div>
      )}
      {waiting.length > 0 && (
        <section>
          <h2 className={styles.sectionTitle}>Waiting for you</h2>
          <JobRows jobs={waiting} projectName={projectName} onOpen={onOpen} />
        </section>
      )}
      {rest.length > 0 && (
        <section>
          {waiting.length > 0 && <h2 className={styles.sectionTitle}>Everything else</h2>}
          <JobRows jobs={rest} projectName={projectName} onOpen={onOpen} />
        </section>
      )}
      {creating && (
        <NewJobSheet
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            onOpen(id);
          }}
        />
      )}
    </>
  );
}

function JobRows({ jobs, projectName, onOpen }: { jobs: JobView[]; projectName: (id: string) => string; onOpen: (id: string) => void }) {
  return (
    <ul className={styles.list}>
      {jobs.map((job) => (
        <li key={job.id}>
          <button className={styles.row} onClick={() => onOpen(job.id)}>
            <span className={styles.rowTop}>
              <StateBadge state={job.state} />
              <span className={styles.muted}>
                {projectName(job.projectId)} · {relativeTime(new Date(job.updatedAt).toISOString())}
              </span>
            </span>
            <span className={styles.rowPrompt}>{job.prompt}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function StateBadge({ state }: { state: JobView['state'] }) {
  return (
    <span className={styles.badge} data-tone={tone(state)}>
      {STATE_LABEL[state]}
    </span>
  );
}
