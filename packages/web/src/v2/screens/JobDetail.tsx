import type { ApprovalView, JobView, StepView, Task } from '@relay/protocol/v2';
import { useEffect, useState } from 'react';
import { ToolInputPreview } from '../../components/chat/ToolInputPreview';
import { Button } from '../../components/ui/Button';
import { formatTokens, formatUsd } from '../../lib/format';
import { describeChoice } from '../agents';
import { approvalsOf, FINISHED, stepsOf } from '../state';
import { useStore } from '../store';
import styles from '../v2.module.css';
import { CopyBlock } from './CopyBlock';
import { StateBadge } from './JobList';

export function JobDetailScreen({ id, onBack }: { id: string; onBack: () => void }) {
  const { state, loadJob, client } = useStore();
  const [error, setError] = useState<string>();
  const job = state.jobs[id];
  const extras = state.extras[id];
  const steps = stepsOf(state, id);
  const approvals = approvalsOf(state, id);
  const pending = approvals.filter((approval) => !approval.decision);

  useEffect(() => {
    loadJob(id).catch((e: Error) => setError(e.message));
  }, [id, loadJob]);
  // The merge command only comes with the full job: fetch it once the job is done.
  useEffect(() => {
    if (job?.state === 'done' && !extras?.mergeCommand) void loadJob(id).catch(() => undefined);
  }, [job?.state, extras?.mergeCommand, id, loadJob]);

  if (!job) return <p className={styles.muted}>{error ?? 'Loading…'}</p>;
  const waitingUntil = steps.find((step) => step.state === 'queued' && step.notBefore && step.notBefore > Date.now())?.notBefore;
  const run = (action: () => Promise<unknown>) => action().then(() => setError(undefined), (e: Error) => setError(e.message));

  return (
    <article className={styles.stack}>
      <button className={styles.back} onClick={onBack}>
        ‹ Jobs
      </button>
      <header className={styles.jobHeader}>
        <StateBadge state={job.state} />
        <p className={styles.prompt}>{job.prompt}</p>
        <p className={styles.muted}>
          {extras?.projectPath ?? ''} · <code>{job.branch}</code>
          {job.autopilot && ' · autopilot'}
          {job.reworkCount > 0 && ` · rework ${job.reworkCount}/2`}
        </p>
      </header>

      {error && <p className={styles.error}>{error}</p>}
      {waitingUntil && (
        <div className={styles.notice}>
          Claude's usage limit was reached. The job carries on at{' '}
          {new Date(waitingUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.
        </div>
      )}
      {pending.map((approval) => (
        <ApprovalCard key={approval.id} approval={approval} onAnswer={(decision, message) => run(() => client.decide(approval, decision, message))} />
      ))}
      {job.state === 'plan_review' && job.plan && <PlanReview job={job} onDone={(action) => run(action)} />}
      {job.state === 'done' && extras?.mergeCommand && (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>Ready to merge</h2>
          <p className={styles.muted}>The work is on its own branch. To take it, run on the Mac:</p>
          <CopyBlock text={extras.mergeCommand} />
        </div>
      )}
      {job.state === 'failed' && job.error && <div className={styles.errorCard}>{job.error}</div>}

      {job.plan && job.state !== 'plan_review' && (
        <section>
          <h2 className={styles.sectionTitle}>Plan</h2>
          <ol className={styles.tasks}>
            {job.plan.tasks.map((task, index) => (
              <li key={index} data-done={index < job.taskIndex || ['reviewing', 'done'].includes(job.state)}>
                {task.title}
              </li>
            ))}
          </ol>
        </section>
      )}

      <section>
        <h2 className={styles.sectionTitle}>Steps</h2>
        <ol className={styles.steps}>
          {steps.map((step) => (
            <StepRow key={step.id} step={step} />
          ))}
        </ol>
      </section>

      {!FINISHED.includes(job.state) && (
        <Button
          variant="danger"
          onClick={() => {
            if (confirm('Cancel this job? Work already committed stays on its branch.')) void run(() => client.cancel(job.id));
          }}
        >
          Cancel job
        </Button>
      )}
    </article>
  );
}

function ApprovalCard({ approval, onAnswer }: { approval: ApprovalView; onAnswer: (decision: 'allow' | 'deny', message?: string) => void }) {
  const [message, setMessage] = useState('');
  return (
    <div className={styles.attentionCard}>
      <h2 className={styles.cardTitle}>An agent asks to use {approval.tool}</h2>
      <p className={styles.muted}>{approval.reason}</p>
      <ToolInputPreview toolName={approval.tool} input={approval.input} />
      <input
        className={styles.input}
        placeholder="Why not? (sent to the agent if you deny)"
        value={message}
        onChange={(event) => setMessage(event.target.value)}
      />
      <div className={styles.actions}>
        <Button variant="danger" onClick={() => onAnswer('deny', message.trim() || undefined)}>
          Deny
        </Button>
        <Button variant="primary" onClick={() => onAnswer('allow')}>
          Allow
        </Button>
      </div>
    </div>
  );
}

function PlanReview({ job, onDone }: { job: JobView; onDone: (action: () => Promise<unknown>) => void }) {
  const { client } = useStore();
  const [tasks, setTasks] = useState<Task[]>(() => job.plan!.tasks.map((task) => ({ ...task })));
  const [feedback, setFeedback] = useState('');
  const edited = JSON.stringify(tasks) !== JSON.stringify(job.plan!.tasks);
  const update = (index: number, change: Partial<Task>) => setTasks((all) => all.map((task, i) => (i === index ? { ...task, ...change } : task)));

  return (
    <div className={styles.attentionCard}>
      <h2 className={styles.cardTitle}>Review the plan</h2>
      <p className={styles.muted}>Claude split the job into these tasks. Edit them, then approve, or send the plan back.</p>
      <ol className={styles.editTasks}>
        {tasks.map((task, index) => (
          <li key={index}>
            <input className={styles.input} value={task.title} onChange={(event) => update(index, { title: event.target.value })} aria-label={`Task ${index + 1} title`} />
            <textarea
              className={styles.textarea}
              rows={2}
              value={task.detail}
              onChange={(event) => update(index, { detail: event.target.value })}
              aria-label={`Task ${index + 1} details`}
            />
            {task.files.length > 0 && <span className={styles.muted}>{task.files.join(', ')}</span>}
            {tasks.length > 1 && (
              <Button size="s" variant="ghost" onClick={() => setTasks((all) => all.filter((_, i) => i !== index))}>
                Remove task
              </Button>
            )}
          </li>
        ))}
      </ol>
      <Button size="s" variant="ghost" onClick={() => setTasks((all) => [...all, { title: '', detail: '', files: [] }])}>
        + Add task
      </Button>
      <Button
        variant="primary"
        disabled={tasks.some((task) => !task.title.trim())}
        onClick={() => onDone(() => client.approvePlan(job.id, edited ? tasks.map((t) => ({ ...t, title: t.title.trim() })) : undefined))}
      >
        {edited ? 'Approve edited plan' : 'Approve plan'}
      </Button>
      <label className={styles.label}>
        Or tell Claude what to change
        <textarea className={styles.textarea} rows={2} value={feedback} onChange={(event) => setFeedback(event.target.value)} />
      </label>
      <Button disabled={!feedback.trim()} onClick={() => onDone(() => client.requestChanges(job.id, feedback.trim()))}>
        Send back for a new plan
      </Button>
    </div>
  );
}

const KIND: Record<StepView['kind'], string> = { plan: 'Plan', implement: 'Implement', review: 'Review' };

function StepRow({ step }: { step: StepView }) {
  const title =
    step.input.kind === 'implement'
      ? step.input.reworkNotes
        ? 'Implement: review fixes'
        : `Implement ${step.input.taskNumber}/${step.input.taskCount}: ${step.input.task.title}`
      : KIND[step.kind];
  return (
    <li className={styles.step} data-state={step.state}>
      <div className={styles.stepTop}>
        <span>{title}</span>
        <span className={styles.muted}>
          {step.agent && `${describeChoice({ agent: step.agent, model: step.model })} · `}
          {step.state}
          {step.attempt > 1 && ` · attempt ${step.attempt}`}
        </span>
      </div>
      {step.usage && (
        <div className={styles.muted}>
          {formatTokens(step.usage.inputTokens + step.usage.outputTokens)} tokens{step.usage.costUsd > 0 && ` · ~${formatUsd(step.usage.costUsd)}`}
        </div>
      )}
      <StepOutput step={step} />
      {step.error && step.state !== 'succeeded' && <div className={styles.stepError}>{step.error}</div>}
    </li>
  );
}

function StepOutput({ step }: { step: StepView }) {
  const output = step.output as { summary?: string; verdict?: string; notes?: string; reason?: string; tasks?: Task[] } | null;
  if (!output || step.state !== 'succeeded') return null;
  if (step.kind === 'review') {
    const text = output.verdict === 'approve' ? output.summary : output.verdict === 'rework' ? output.notes : output.reason;
    return (
      <p className={styles.stepText}>
        <strong>{output.verdict === 'approve' ? 'Approved' : output.verdict === 'rework' ? 'Needs rework' : 'Rejected'}.</strong> {text}
      </p>
    );
  }
  if (step.kind === 'plan') {
    const count = output.tasks?.length ?? 0;
    return <p className={styles.stepText}>{count === 1 ? '1 task' : `${count} tasks`}</p>;
  }
  return output.summary ? <p className={styles.stepText}>{output.summary}</p> : null;
}
