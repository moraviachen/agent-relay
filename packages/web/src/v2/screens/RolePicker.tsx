import type { AgentCapability, AgentChoice, Role, RoleChoices } from '@relay/protocol/v2';
import { ROLE_LABEL } from '../agents';
import styles from '../v2.module.css';

/** Three rows: an agent and a model for planning, implementing and reviewing. */
export function RolePicker({
  roles,
  agents,
  onChange,
}: {
  roles: RoleChoices;
  agents: AgentCapability[];
  onChange: (roles: RoleChoices) => void;
}) {
  const set = (role: Role, choice: AgentChoice) => onChange({ ...roles, [role]: choice });
  return (
    <div className={styles.roles}>
      {(['planner', 'implementer', 'reviewer'] as const).map((role) => {
        const choice = roles[role];
        const agent = agents.find((a) => a.id === choice.agent);
        const models = agent?.models ?? [];
        return (
          <div key={role} className={styles.roleRow}>
            <span className={styles.roleName}>{ROLE_LABEL[role]}</span>
            <select
              className={styles.input}
              aria-label={`${ROLE_LABEL[role]}: agent`}
              value={choice.agent}
              onChange={(event) => set(role, { agent: event.target.value })}
            >
              {!agent && <option value={choice.agent}>{choice.agent} (not available)</option>}
              {agents.map((a) => (
                <option key={a.id} value={a.id} disabled={!a.available}>
                  {a.label}
                  {a.available ? '' : ' (unavailable)'}
                </option>
              ))}
            </select>
            <select
              className={styles.input}
              aria-label={`${ROLE_LABEL[role]}: model`}
              value={choice.model && choice.model !== agent?.defaultModel ? choice.model : ''}
              onChange={(event) => set(role, event.target.value ? { agent: choice.agent, model: event.target.value } : { agent: choice.agent })}
            >
              <option value="">Default</option>
              {models
                .filter((m) => m !== agent?.defaultModel)
                .map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              {choice.model && !models.includes(choice.model) && <option value={choice.model}>{choice.model}</option>}
            </select>
          </div>
        );
      })}
    </div>
  );
}
