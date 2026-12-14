import { defaultAgents } from '@relay/agents';
import { DAEMON_PROTOCOL_VERSION } from '@relay/protocol/v2';

// Milestone 1 placeholder. Milestone 3 adds pairing, the outbound WebSocket,
// leases and the step runner; milestone 4 runs real agent steps.
const profiles = defaultAgents().map((profile) => profile.id).join(', ');
console.log(`Agent Relay daemon, protocol v${DAEMON_PROTOCOL_VERSION}. Not implemented yet. Profiles: ${profiles}.`);
