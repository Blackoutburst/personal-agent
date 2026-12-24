// Agent providers for C-chan's runner (#72, docs/AGENT-RUNNER.md). A provider turns a launch into one headless
// command that runs inside the sandbox (#71), and turns that command's output lines into normalized events. The runner
// never knows which CLI it is driving: adding Codex means adding one object here, nothing else.
//
// Provider interface:
//   name                      'claude' | 'codex'
//   available                 false while the backend is only a reserved slot
//   models                    { alias: provider model id }; the runner accepts only these aliases
//   command({ model, maxTurns, systemPrompt })  -> { binary, args, env }   prompt goes on stdin
//   parseLine(line)           -> [{ type: 'session'|'turn'|'tool'|'rate'|'done'|'error', ... }]
import { parseLine as parseClaudeLine } from './providers/claude.mjs';
import { dirname } from 'node:path';
import { sandboxProgram } from './sandbox-programs.mjs';

export const READ_ONLY_DENY = 'Edit,MultiEdit,Write,NotebookEdit';
const TRANSIENT = /\b(429|529)\b|overloaded|too many requests|rate.?limit/i;

// How the CLI reports a login the provider or the login relay refused (#129). Only for agent runs: the companion shares
// parseClaudeLine and keeps its own error codes.
const LOGIN_REFUSED = /failed to authenticate/i;

// The login relay (#129, docs/AGENT-REACH.md): with it on, the CLI gets this address and a placeholder instead of a login.
// Nonessential traffic is off because those calls skip the relay and would only fail on the placeholder.
export const LOGIN_RELAY_ENV = Object.freeze({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:879', CLAUDE_CODE_OAUTH_TOKEN: 'held-by-the-login-relay',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });

// Every run has its own HOME and Claude config (#141), new, in its unit's private /tmp: no earlier run could write there, and systemd
// deletes them with the unit. run-workspace.sh makes them. Only the login file is shared: the CLI renews it and keeps its lock in the
// same folder, so runs at the same time do not fight over a renewal and no copy of the login exists.
export const RUN_TMP = '/tmp';
const HOME = `${RUN_TMP}/home`;
export const runEnv = () => ({
  HOME, CLAUDE_CONFIG_DIR: `${RUN_TMP}/claude`, CLAUDE_SECURESTORAGE_CONFIG_DIR: '/var/lib/cchan-agents/claude',
  PATH: `${dirname(sandboxProgram('node'))}:/usr/local/bin:/usr/bin:/bin`, DISABLE_AUTOUPDATER: '1', GIT_TERMINAL_PROMPT: '0',
  // These look up the user's folder in the system's user list and ignore HOME.
  MAVEN_OPTS: `-Duser.home=${HOME}`, GRADLE_USER_HOME: `${HOME}/.gradle`, GIT_SSH_COMMAND: 'ssh -F /dev/null'
});

// The second layer (#130, kept in #141): an `env` block in .claude.json or in the branch's own .claude/settings.json overrides the
// environment the runner gives the CLI. An earlier run can no longer write the first, but a run that is active at the same moment
// can. Values in --settings win over it. The CLI cannot unset a variable this way,
// so '' stands for "not set"; only variables for which that was seen to be harmless are here. The rest, with the reasons, is in
// docs/AGENT-REACH.md. These values are visible to other processes: never a login or token.
const EMPTY = [
  // another server, another login, or a copy of the run sent elsewhere
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_PROFILE', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_EXTRA_BODY',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'CLAUDE_CODE_HOST_CREDS_FILE',
  'ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID', 'CLAUDE_CODE_CLIENT_DATA_URL',
  'CLAUDE_CODE_ENABLE_TELEMETRY', 'ENABLE_BETA_TRACING_DETAILED', 'BETA_TRACING_ENDPOINT',
  'OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_SYSTEM_PROMPTS', 'OTEL_LOG_RAW_API_BODIES', 'OTEL_LOG_TOOL_CONTENT',
  'OTEL_LOG_TOOL_DETAILS', 'OTEL_LOG_TOOL_NAMES', 'OTEL_LOG_MANAGED_SETTINGS',
  // prints every request, with the login, on stderr
  'BUN_CONFIG_VERBOSE_FETCH',
  // code that is loaded into the CLI or its commands
  'BASH_ENV', 'ENV', 'SHELLOPTS', 'CLAUDE_ENV_FILE', 'CLAUDE_CODE_SHELL_PREFIX', 'CLAUDE_CODE_PLUGIN_DIRS',
  'CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH', 'NODE_OPTIONS', 'NODE_PATH', 'BUN_OPTIONS',
  'PYTHONPATH', 'PERL5OPT', 'PERL5LIB',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_PROXY_COMMAND'
];
export const pinnedEnv = () => ({
  ...Object.fromEntries(EMPTY.map(name => [name, ''])),
  ANTHROPIC_BASE_URL: 'https://api.anthropic.com', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  // Login profiles. The CLI ignores '' here, and the default folder is in HOME, where agents can write; only root can make this one.
  ANTHROPIC_CONFIG_DIR: '/nonexistent',
  ...runEnv(),
  SHELL: '/bin/bash', CLAUDE_CODE_SHELL: '/bin/bash', GIT_PAGER: 'cat'
});

export const claude = Object.freeze({
  name: 'claude',
  available: true,
  models: Object.freeze({
    haiku: 'claude-haiku-5-5',
    sonnet: 'claude-sonnet-5-5',
    opus: 'claude-opus-5-6',
    fable: 'claude-fable-5-1'
  }),
  // The sandbox is the boundary (no credentials, no other users' files, its own unit), so the agent may edit, run
  // tests and commit in its worktree without prompts. No MCP servers: the agent has no Board or app access; the runner
  // reports for it.
  // readOnly (#73): an agent without the commit action gets no file-editing tools. Its Bash can still run tests, so the
  // runner also checks afterwards that the branch did not change.
  // --setting-sources (#130): the user's settings, skills and CLAUDE.md are not loaded; since #141 there are none.
  // A read-only run (every review) does not load the repo's
  // either: the reviewed branch could bring hooks along that run inside its own review. The prompt says to read CLAUDE.md.
  // --settings (#130): see pinnedEnv. `pinned` replaces single values, for tests that run the CLI outside the sandbox.
  command({ model, maxTurns, systemPrompt = null, readOnly = false, loginRelay = false, pinned = {} }) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--max-turns', String(maxTurns),
      '--permission-mode', 'bypassPermissions', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', readOnly ? '' : 'project',
      // LOGIN_RELAY_ENV holds the relay's address and a public placeholder, not a login.
      '--settings', JSON.stringify({ env: { ...pinnedEnv(), ...(loginRelay ? LOGIN_RELAY_ENV : {}), ...pinned } })];
    if (readOnly) args.push('--disallowedTools', READ_ONLY_DENY);
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
    return { binary: sandboxProgram('claude'), args, env: { ...runEnv(), ...(loginRelay ? LOGIN_RELAY_ENV : {}) } };
  },
  parseLine(line) {
    const events = [];
    let value = null;
    try { value = JSON.parse(line); } catch { return events; }
    // One assistant message is one model turn; count them for the Board progress line.
    if (value?.type === 'assistant') events.push({ type: 'turn' });
    if (value?.type === 'result' && value.subtype === 'error_max_turns') {
      events.push({ type: 'error', code: 'MAX_TURNS', detail: 'The run used all its turns.' });
      return events;
    }
    for (const event of parseClaudeLine(line)) {
      if (event.type === 'delta' || event.type === 'acting') continue;
      if (event.type === 'error' && event.code === 'PROVIDER_ERROR' && LOGIN_REFUSED.test(event.detail ?? '')) event.code = 'NOT_SIGNED_IN';
      // A transient API rate limit or overload is its own failure reason, so C-chan retries later (#72).
      if (event.type === 'error' && event.code === 'PROVIDER_ERROR' && TRANSIENT.test(event.detail ?? '')) event.code = 'RATE_LIMITED';
      events.push(event);
    }
    return events;
  }
});

// Reserved slot (#77): `codex exec --json` in the same sandbox, with its own CODEX_HOME login. Not enabled until
// Blackout says go; launching with it is refused as PROVIDER_UNAVAILABLE.
export const codex = Object.freeze({
  name: 'codex',
  available: false,
  models: Object.freeze({}),
  command() { throw new Error('The Codex backend is not enabled yet (#77).'); },
  parseLine() { return []; }
});

export const PROVIDERS = Object.freeze({ claude, codex });

// Resolve a launch's provider and model alias. Returns { provider, model } or throws with a code.
export function resolveModel(providerName = 'claude', alias) {
  const provider = PROVIDERS[providerName];
  if (!provider) throw Object.assign(new Error('Unknown provider.'), { code: 'INVALID' });
  if (!provider.available) throw Object.assign(new Error(`The ${provider.name} backend is not enabled yet.`), { code: 'PROVIDER_UNAVAILABLE' });
  const model = Object.hasOwn(provider.models, alias) ? provider.models[alias] : null;
  if (!model) throw Object.assign(new Error(`Unknown model. Use one of: ${Object.keys(provider.models).join(', ')}.`), { code: 'INVALID' });
  return { provider, model };
}
