// Fails fast with a clear message on old Node/npm. npm 6 doesn't understand
// workspaces, which makes scripts loop and @relay/* packages fail to resolve.
const major = (v) => Number(String(v).split('.')[0]);
const node = process.versions.node;
const ua = process.env.npm_config_user_agent || '';
const npm = (ua.match(/npm\/(\d+[\d.]*)/) || [])[1];
const problems = [];
if (major(node) < 20) problems.push(`Node ${node} found, need 20+`);
if (npm && major(npm) < 8) problems.push(`npm ${npm} found, need 8+`);
if (problems.length) {
  console.error(`\nAgent Relay: ${problems.join('; ')}.`);
  console.error('Fix: install the current Node LTS (brew install node, or nvm install --lts), then:');
  console.error('  rm -rf node_modules packages/*/node_modules && npm install\n');
  process.exit(1);
}
