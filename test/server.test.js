// Replays recorded hook events against the app's real server (the app/*.swift files, built headless from test/server) and
// checks the session snapshot the page would get. Each file in test/replay is a list of steps: a POST to send, or an
// `expect` holding what /events should show by then (sessions, and settings if the step lists them).
// `UPDATE=1 npm test` rewrites the expect steps from what the server does now; read the diff.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Run from inside a Claude Code session, every process the tests spawn inherits that session's socket value, and the server claims launchd's children
// carrying a session's value as that session's: it would take the outer session's dev servers and Lantern itself into the sessions counted here.
delete process.env.CLAUDE_CODE_MESSAGING_SOCKET;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-test-'));
const BIN = path.join(tmp, 'lantern-server');
test.before(() => execFileSync('swiftc', ['-Onone', '-o', BIN, ...fs.readdirSync(path.join(ROOT, 'app')).filter(f => f.endsWith('.swift') && f !== 'main.swift').map(f => 'app/' + f), 'test/server/main.swift'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] }));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const wait = ms => new Promise(r => setTimeout(r, ms));
// Polls `fn` until it returns something truthy and returns that, or throws after `timeout` ms. Tests wait on the
// condition they mean, never on a fixed sleep, so a slow or loaded machine only makes them slower, not red. A throw
// (a file the server hasn't written yet) counts as "not yet"; on timeout the last one is rethrown, else `what` is.
async function until(fn, what, timeout = 20000) {
  let err;
  for (const end = Date.now() + timeout; ; await wait(25)) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { err = e; }
    if (Date.now() > end) throw err ?? new Error(`timed out waiting for ${what}`);
  }
}

// A server of its own: HOME, the Claude folder and the data folder all live in a fresh temp folder, and PATH is empty,
// so it can't see real sessions (ps, lsof) or drive a terminal (osascript). `files` are written there first, and
// `prep(home)` runs after them, for anything a file's text can't say (its mode, its age). `env` adds to the server's.
async function serve(t, files = {}, prep = () => {}, extra = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text);
  }
  prep(home);
  // Port 0: the server takes whichever port is free and says which once it's listening, so no other process can take
  // it first and a slow start only takes longer.
  const env = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), LANTERN_DATA: path.join(home, 'data'), LANTERN_PORT: '0', LANTERN_WEB: ROOT, PATH: path.join(home, 'no-bin'), LANTERN_TAILSCALE: path.join(home, 'no-bin/tailscale'), LANTERN_REX: path.join(home, 'no-bin/rex'), // not the real Tailscale or Rex
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, ...extra }; // days are local, so the server reads them in our zone
  const child = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  t.server = child; // for a test that stalls it (SIGSTOP)
  let out = '';
  t.output = () => out;
  child.stdout.on('data', chunk => out += chunk);
  return until(() => out.match(/^Lantern lit at (\S+)$/m)?.[1], 'the server to start');
}

const post = (base, url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// What a page connecting now gets: the sessions and the settings, read off the start of the event stream.
const snapshot = base => new Promise((done, fail) => {
  const req = http.get(base + '/events', res => {
    let text = '';
    const out = {};
    res.on('data', chunk => {
      text += chunk;
      for (const block of text.split('\n\n').slice(0, -1)) {
        const event = block.match(/^event: (.+)$/m)?.[1], data = block.match(/^data: (.*)$/m)?.[1];
        if (event === 'settings') out.settings = JSON.parse(data);
        if (event === 'prose') out.prose = JSON.parse(data);
        if (event === 'name') out.name = JSON.parse(data);
        if (event === 'reviews') out.reviews = JSON.parse(data);
        if (event === 'stale') out.stale = JSON.parse(data);
        if (event === 'desk') out.desk = JSON.parse(data);
        if (!event && data) { out.sessions = JSON.parse(data); req.destroy(); return done(out); }
      }
    });
  });
  req.on('error', e => e.code !== 'ECONNRESET' && fail(e));
});
// Times become "<time>". A null iterm or parent goes too: the server's startup passes that look for iTerm tabs (none
// here, with no osascript) and side sessions mark whichever sessions exist when they land, so it only says how fast
// the test ran.
const normalize = v => JSON.parse(JSON.stringify(v, (k, x) => ['iterm', 'parent'].includes(k) && x === null ? undefined : typeof x === 'number' && x > 1e12 ? '<time>' : x));
const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;

// Runs one replay file. Expect steps retry for up to 20 seconds, since seeding, the session-text pool and side-session
// links land async, and slowly on a busy CI machine.
async function replay(t, name, files) {
  const file = path.join(__dirname, 'replay', name + '.json'), steps = JSON.parse(fs.readFileSync(file, 'utf8'));
  const base = await serve(t, files);
  for (const step of steps) {
    if (step.post) { await post(base, step.post, step.body); continue; }
    let got;
    await until(async () => {
      const s = normalize(await snapshot(base));
      got = { sessions: s.sessions, ...('settings' in step.expect ? { settings: s.settings } : {}), ...('prose' in step.expect ? { prose: s.prose } : {}) };
      try { assert.deepStrictEqual(got, step.expect); return true; } catch { return false; }
    }, `${name}: step ${steps.indexOf(step)} to match`).catch(() => {}); // the assertion below reports the difference
    if (process.env.UPDATE) step.expect = sorted(got);
    else assert.deepStrictEqual(got, step.expect, `${name}: step ${steps.indexOf(step)}`);
  }
  if (process.env.UPDATE) fs.writeFileSync(file, JSON.stringify(steps, null, 2) + '\n');
}

test('a turn: start, prompt, tool, stop leaves it waiting with its card', t => replay(t, 'turn'));
test('a turn that ends with background agents running is paused, and their activity keeps it paused', t => replay(t, 'paused'));
test('a turn that asks a question or names a Blocker is waiting, with the question as its note', t => replay(t, 'question'));
test('snooze outlasts new turns, and wake', t => replay(t, 'snooze'));
test('a manual /compact ends idle, an automatic one leaves the session as it was', t => replay(t, 'compact'));

// Auto-compaction fires hooks whether or not a turn is running (PreCompact, PostCompact, then SessionStart with source
// compact), and what they leave behind has to be what the session was before: an idle one still waiting on me with its
// note, a busy one still working.
async function compaction(t) {
  const base = await serve(t), id = 'auto-compact';
  const hook = (hook_event_name, more = {}) => post(base, '/event', { session_id: id, hook_event_name, cwd: '/w', ...more });
  const shown = async () => { const s = (await snapshot(base)).sessions.find(x => x.id === id); return [s.state, s.note]; };
  const compact = async (expected) => {
    for (const [ev, more] of [['PreCompact', { trigger: 'auto' }], ['PostCompact', { trigger: 'auto' }], ['SessionStart', { source: 'compact' }]]) {
      await hook(ev, more);
      assert.deepStrictEqual(await shown(), expected, ev);
    }
  };
  return { hook, shown, compact };
}
test('an automatic compaction on a finished turn with no turn after it leaves the session waiting', async t => {
  const { hook, shown, compact } = await compaction(t);
  await hook('UserPromptSubmit', { prompt: 'go' });
  await hook('Stop', { last_assistant_message: 'Done.' });
  assert.deepStrictEqual(await shown(), ['waiting', 'Finished its turn']);
  await compact(['waiting', 'Finished its turn']);
});
test('a prompt after an automatic compaction is a working turn as usual', async t => {
  const { hook, shown, compact } = await compaction(t);
  await hook('UserPromptSubmit', { prompt: 'go' });
  await hook('Stop', { last_assistant_message: 'Done.' });
  await compact(['waiting', 'Finished its turn']);
  await hook('UserPromptSubmit', { prompt: 'and now this' });
  assert.deepStrictEqual(await shown(), ['working', '']);
  await hook('Stop', { last_assistant_message: 'Done again.' });
  assert.deepStrictEqual((await shown())[0], 'waiting');
});
test('an automatic compaction in the middle of a turn keeps the session working until its Stop', async t => {
  const { hook, shown, compact } = await compaction(t);
  await hook('UserPromptSubmit', { prompt: 'go' });
  await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  await compact(['working', '']);
  await hook('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.deepStrictEqual(await shown(), ['working', '']);
  await hook('Stop', { last_assistant_message: 'Done.' });
  assert.deepStrictEqual(await shown(), ['waiting', 'Finished its turn']);
});

test('a restart seeds a transcript with no turn line anywhere as at its prompt', async t => {
  const id = UUID(8), line = JSON.stringify({ type: 'attachment', sessionId: id, cwd: '/w', attachment: { type: 'file', content: 'x'.repeat(10000) } });
  const base = await serve(t, { [`.claude/projects/-w/${id}.jsonl`]: Array(400).fill(line).join('\n') + '\n' }); // 4 MB, past the first two windows
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id), 'the transcript to be seeded');
  assert.strictEqual(s.state, 'idle');
});

// Dace's "qa script" session (Oct 22, 02:29Z) was left working after a restart. Its turn had ended; an automatic compaction
// then wrote the boundary and summary, followed by ~300 KB of re-injected files and attachments, which pushed both out of
// the 256 KB window the seed reads, so it found no turn line at all and read the session as mid-turn. Seeding reads back
// until it finds one.
test('a restart seeds a session whose transcript ends in a compaction as at its prompt, however much the compaction re-injected after it', async t => {
  const id = UUID(7), line = o => JSON.stringify({ sessionId: id, cwd: '/w', ...o });
  const turn = [line({ type: 'user', message: { role: 'user', content: 'go' } }), line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }),
    line({ type: 'system', subtype: 'turn_duration' }), line({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } })];
  const attachments = Array.from({ length: 30 }, () => line({ type: 'attachment', attachment: { type: 'file', content: 'x'.repeat(10000) } }));
  const base = await serve(t, { [`.claude/projects/-w/${id}.jsonl`]: [...turn, ...attachments].join('\n') + '\n' });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id), 'the transcript to be seeded');
  assert.strictEqual(s.state, 'idle');
});
test('SessionEnd removes the session', t => replay(t, 'session-end'));
test('a turn\'s plain sentences become its prose, consecutive ones joined into runs, without code, links, names, digits or talk to the person', t => replay(t, 'prose'));
test('posting quietUntil without a style keeps the lantern style', t => replay(t, 'quiet-keeps-style'));

// Background tasks: a session waiting on them counts as working while a task is younger than LANTERN_TASK_FRESH_SECONDS
// or an agent was heard from within LANTERN_AGENT_FRESH_SECONDS; past both it's a finished turn waiting on me, flipped by
// the sweep (every LANTERN_SWEEP_SECONDS) with no new event.
const bg = (agentFresh, taskFresh) => ({ LANTERN_AGENT_FRESH_SECONDS: String(agentFresh), LANTERN_TASK_FRESH_SECONDS: String(taskFresh), LANTERN_SWEEP_SECONDS: '0.1' });
// A task only counts when the session itself started it: the tool result carrying its backgroundTaskId is in the
// session's own transcript, timestamped when it started. `started` is that line, `S1_TRANSCRIPT` s1's transcript.
const S1_TRANSCRIPT = '.claude/projects/-w/s1.jsonl';
const started = (id, at = Date.now()) => ({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: `Command running in background with ID: ${id}` }] }, toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id } });
const stopWith = (home, ...tasks) => ({ session_id: 's1', hook_event_name: 'Stop', cwd: '/w', transcript_path: path.join(home, S1_TRANSCRIPT), last_assistant_message: 'Running in the background.', background_tasks: tasks });
const SERVER = { id: 'b1', type: 'shell', status: 'running', description: 'preview server', command: 'npm run preview' };
const s1 = async base => (await snapshot(base)).sessions.find(s => s.id === 's1');
const agentTool = { session_id: 's1', hook_event_name: 'PreToolUse', cwd: '/w', agent_id: 'a1', agent_type: 'sonnet-implement', tool_name: 'Read', tool_input: { file_path: '/w/x.js' } };
const agentDone = { ...agentTool, hook_event_name: 'PostToolUse' }; // its tool returned: until its next event it's quiet

test('a background agent that keeps firing hook events keeps its session working, waits on me once quiet, and wakes again', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, bg(1, 0.3));
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await post(base, '/event', agentTool);
  await post(base, '/event', stopWith(home, { id: 'a1', type: 'subagent', status: 'running', description: 'Audit it', agent_type: 'sonnet-implement' }));
  for (const end = Date.now() + 2500; Date.now() < end; await wait(200)) { // well past the task's 0.3s, the agent busy all along
    await post(base, '/event', agentTool);
    assert.strictEqual((await s1(base)).state, 'paused');
  }
  await post(base, '/event', agentDone);
  const quiet = await until(async () => { const s = await s1(base); return s.state === 'waiting' && s; }, 'the quiet session to wait on me');
  assert.strictEqual(quiet.note, 'Finished its turn (1 agent still running)');
  await post(base, '/event', agentTool);
  await until(async () => (await s1(base)).state === 'paused', 'the agent firing again to wake it');
});

// Claude Code's "idle, waiting for input" nudge comes about a minute into any wait, a quiet handover's included. It's not
// a new thing to answer, so it leaves the handover as it was, and the agent firing again still wakes it. That wake isn't
// Dace answering the wait, so the stats log ends it as resumed, out of the answer times.
test('an idle nudge on a quiet handover keeps it a finished turn the agent can still wake, and the wake isn\'t an answer', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, bg(1, 0.3));
  const waits = () => JSON.parse(execFileSync('sqlite3', ['-json', path.join(home, 'data/stats.sqlite'),
    "SELECT ended IS NOT NULL AS ended, json_extract(data, '$.how') AS how FROM spans WHERE session = 's1' AND kind = 'waiting'"], { encoding: 'utf8' }) || '[]');
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await post(base, '/event', agentTool);
  await post(base, '/event', agentDone);
  await post(base, '/event', stopWith(home, { id: 'a1', type: 'subagent', status: 'running', description: 'Audit it', agent_type: 'sonnet-implement' }));
  await until(async () => (await s1(base)).state === 'waiting', 'the quiet handover to wait on me');
  await until(() => waits().length, 'the wait to be logged'); // the log looks on the next broadcast
  await post(base, '/event', { session_id: 's1', hook_event_name: 'Notification', cwd: '/w', notification_type: 'idle_prompt', message: 'Claude is waiting' });
  const nudged = await s1(base);
  assert.deepStrictEqual({ state: nudged.state, note: nudged.note }, { state: 'waiting', note: 'Finished its turn (1 agent still running)' });
  await post(base, '/event', agentTool);
  await until(async () => (await s1(base)).state === 'paused', 'the agent firing again to wake it');
  assert.deepStrictEqual(await until(() => waits()[0].ended && waits(), 'the wait to end in the log'), [{ ended: 1, how: 'resumed' }]);
});

// An agent inside one long tool call (npm test, a CI watch) fires nothing and writes nothing until it returns, however
// long that takes. It's busy, so its session stays paused on it rather than landing as a false alarm.
test('an agent in the middle of a long tool call keeps its session paused past the agent freshness', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, bg(0.5, 0.3));
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await post(base, '/event', { ...agentTool, tool_name: 'Bash', tool_input: { command: 'npm test' } });
  await post(base, '/event', stopWith(home, { id: 'a1', type: 'subagent', status: 'running', description: 'Audit it', agent_type: 'sonnet-implement' }));
  await wait(1500); // three times the agent freshness, a sweep every 0.1s
  assert.deepStrictEqual((await s1(base)).state, 'paused');
  await post(base, '/event', { ...agentDone, tool_name: 'Bash', tool_input: { command: 'npm test' } });
  await until(async () => (await s1(base)).state === 'waiting', 'the agent going quiet after its tool returns');
});

// A subagent whose SubagentStop never came is dropped once it's been quiet past LANTERN_AGENT_EXPIRE_SECONDS, even in a
// session whose process is alive (the sweep leaves those sessions open), and re-appears if it fires again. One whose
// transcript ends in a finished turn goes as soon as it's been quiet LANTERN_AGENT_CHECK_SECONDS, long before the expiry.
const agentEnv = expire => ({ LANTERN_AGENT_EXPIRE_SECONDS: String(expire), LANTERN_AGENT_CHECK_SECONDS: '0.2', LANTERN_SWEEP_SECONDS: '0.1' });
const agentFire = (base, home, ev) => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(process.pid) },
  body: JSON.stringify({ ...ev, transcript_path: path.join(home, '.claude/projects/-w/s1.jsonl') }) });
const agentIds = async base => (await s1(base)).subagents.map(a => a.id);

test('a subagent quiet past the expiry is dropped by the sweep, and comes back when it fires again', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(0.5));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await agentFire(base, home, agentTool);
  assert.deepStrictEqual(await agentIds(base), ['a1']);
  await until(async () => (await agentIds(base)).length === 0, 'the quiet subagent to be dropped');
  await agentFire(base, home, agentTool);
  assert.deepStrictEqual(await agentIds(base), ['a1']);
});

test('a subagent whose transcript ends in a finished turn is dropped once quiet, long before the expiry', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await agentFire(base, home, agentTool);
  const dir = path.join(home, '.claude/projects/-w/s1/subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl([user('Audit it')]));
  await wait(500); // quiet past the check threshold, its transcript unfinished: still going
  assert.deepStrictEqual(await agentIds(base), ['a1']);
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl([user('Audit it'), answer('Done.'), turnEnd]));
  await until(async () => (await agentIds(base)).length === 0, 'the finished subagent to be dropped');
});

// Background agents end by calling SubagentHandback with their report, not with a closing turn, and no SubagentStop
// follows: a transcript ending on that call's result is finished too, while one ending on any other tool's result isn't.
test('a subagent whose transcript ends in a hand-back is dropped once quiet, long before the expiry', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await agentFire(base, home, agentTool);
  const dir = path.join(home, '.claude/projects/-w/s1/subagents');
  fs.mkdirSync(dir, { recursive: true });
  const call = name => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name, input: {} }] } });
  const result = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), [JSON.stringify(user('Audit it')), call('Bash'), result].join('\n') + '\n');
  await wait(500); // ends on an ordinary tool's result: still going
  assert.deepStrictEqual(await agentIds(base), ['a1']);
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), [JSON.stringify(user('Audit it')), call('SubagentHandback'), result].join('\n') + '\n');
  await until(async () => (await agentIds(base)).length === 0, 'the handed-back subagent to be dropped');
});

// A hand-back can share its message with other calls: Claude Code writes the message one line per block, so the transcript
// ends on the Bash call's line, the SubagentHandback line, then both results (agent aac33e1a05c9e0ff4's real tail,
// test/fixtures/handback). Claude Code marks the hand-back's result `toolEndsTurn`, which says the run is over whichever
// order the message's lines and results come in (the second agent has its lines swapped).
test('an agent whose hand-back shares its message with other calls is finished', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  const real = fs.readFileSync(path.join(__dirname, 'fixtures/handback/agent-aac33e1a05c9e0ff4.jsonl'), 'utf8').trim().split('\n');
  const swapped = [...real.slice(0, 3), real[4], real[3], ...real.slice(5)];
  const dir = path.join(home, '.claude/projects/-w/s1/subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), real.slice(0, 4).join('\n') + '\n'); // still going: mid-message
  fs.writeFileSync(path.join(dir, 'agent-a2.jsonl'), real.slice(0, 4).join('\n') + '\n');
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  for (const a of ['a1', 'a2']) await agentFire(base, home, { ...agentTool, agent_id: a });
  await wait(500); // quiet past the check, transcripts unfinished
  assert.deepStrictEqual((await agentIds(base)).sort(), ['a1', 'a2']);
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), real.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'agent-a2.jsonl'), swapped.join('\n') + '\n');
  await until(async () => (await agentIds(base)).length === 0, 'both handed-back agents to be dropped');
});

// After an interrupt (or a compaction), the agent carried on: a coordinator's message, then a Bash call and its result
// (agent a800a90975f56f70f's real lines, test/fixtures/after-interrupt). It's mid-turn; reading on back past the call to
// the interrupt or the compact summary would call it finished. The second case swaps the interrupt for the jwt fixture's
// real compact summary.
test('a turn that carries on after an interrupt or a compaction reads as still going', async t => {
  const real = fs.readFileSync(path.join(__dirname, 'fixtures/after-interrupt/agent-a800a90975f56f70f.jsonl'), 'utf8').trim().split('\n');
  const summary = fs.readFileSync(path.join(__dirname, 'fixtures/jwt/61917df1-4b2c-4e20-b413-cc6c479afa20.jsonl'), 'utf8').trim().split('\n').find(l => JSON.parse(l).isCompactSummary);
  const cases = { interrupted: real, compacted: [real[0], summary, ...real.slice(2)] }, file = i => `.claude/projects/-work/${UUID(i)}.jsonl`;
  const base = await serve(t, Object.fromEntries(Object.values(cases).map((lines, i) => [file(i), lines.join('\n') + '\n'])));
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.length === 2 && s; }, 'both transcripts to be seeded');
  assert.deepStrictEqual(Object.keys(cases).map((k, i) => [k, sessions.find(s => s.id === UUID(i)).state]), [['interrupted', 'working'], ['compacted', 'working']]);
});

// One rule for an agent being alive, on every sweep: its transcript is unfinished and recent, or a hook was heard from it
// within LANTERN_AGENT_CHECK_SECONDS. A hooked agent whose transcript isn't there stays only that long.
test('a hooked agent with no transcript stays while it was just heard from, then goes', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, { LANTERN_AGENT_EXPIRE_SECONDS: '600', LANTERN_AGENT_CHECK_SECONDS: '1.5', LANTERN_SWEEP_SECONDS: '0.1' });
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await agentFire(base, home, agentTool);
  await wait(700); // several sweeps, inside the check window
  assert.deepStrictEqual(await agentIds(base), ['a1']);
  await until(async () => (await agentIds(base)).length === 0, 'the agent to go once the check window passes');
});

// The turn handed over to an agent, and the agent is dropped (quiet past the check with no transcript; a lost SubagentStop
// looks the same): nothing is left open, so it's a finished turn waiting on me.
test('a turn whose awaited agent is dropped is a finished turn waiting on me', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await agentFire(base, home, agentTool);
  await agentFire(base, home, stopWith(home, { id: 'a1', type: 'subagent', status: 'running', description: 'Audit it' }));
  assert.deepStrictEqual((({ state, note }) => [state, note])(await s1(base)), ['paused', 'Waiting on 1 agent']);
  const s = await until(async () => { const x = await s1(base); return x.subagents.length === 0 && x; }, 'the agent to be dropped');
  assert.deepStrictEqual([s.state, s.note], ['waiting', 'Finished its turn']);
});

// An agent found from its transcript (no hooks since a restart) keeps its session paused while it writes: each sweep takes
// the transcript's latest time as when it was last heard from, read before the sweep judges the session. The server is
// stopped (SIGSTOP) past the agent's freshness while the agent goes on writing, as a busy machine can stall it. Reads take
// 0.3s here (LANTERN_READ_DELAY_SECONDS, three sweeps), so some are always out when it stops: those finish with times from
// before the stall, older than LANTERN_AGENT_CHECK_SECONDS, and must be read again. And the first sweep after must read
// before it decides. Either way, the session would wait on me for a while its agent works.
test('an agent known only from its transcript keeps its session paused while it keeps writing, across a stalled server', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, { ...bg(3, 0.1), LANTERN_AGENT_CHECK_SECONDS: '1.5', LANTERN_READ_DELAY_SECONDS: '0.3' });
  const dir = path.join(home, '.claude/projects/-w/s1/subagents'), file = path.join(dir, 'agent-a1.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, jsonl([user('Audit it')]));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await until(async () => (await agentIds(base)).join() === 'a1', 'the sweep to find the agent');
  await agentFire(base, home, { ...stopWith(home, { id: 'a1', type: 'subagent', status: 'running', description: 'Audit it' }) });
  await until(async () => (await s1(base)).state === 'paused', 'the session to pause on its agent');
  const write = async ms => { for (const end = Date.now() + ms; Date.now() < end; await wait(200)) fs.appendFileSync(file, jsonl([user('more')])); };
  await write(400); // past one read, so reads are out all the time
  assert.strictEqual((await s1(base)).state, 'paused');
  t.server.kill('SIGSTOP');
  await write(3500); // past the 3s freshness
  fs.appendFileSync(file, jsonl([user('more')]));
  const wrote = fs.statSync(file).mtimeMs;
  t.server.kill('SIGCONT');
  // the reads that were out land, then fresh ones; the session stays paused until the server has heard the last write
  // (the agent's `last` reaches it), and the freshness is wide enough that a slow runner can't outwait it
  for (const end = Date.now() + 20000; ; await wait(20)) {
    const s = await s1(base);
    assert.strictEqual(s.state, 'paused');
    if (s.subagents[0].last >= wrote) break;
    assert.ok(Date.now() < end, 'timed out waiting for the server to hear the last write');
  }
});

// Claude Code fires no hook on a rename, so the sweep notices the new custom-title.json by itself, in a session that's
// waiting and sends nothing more.
test('a rename of a waiting session reaches the page on the next sweep, with no further hook event', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  const dir = path.join(home, '.claude/projects/-w/s1');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir + '.jsonl', jsonl([user('hi'), answer('Done.'), turnEnd]));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'Stop', cwd: '/w', last_assistant_message: 'Done.' });
  await wait(300); // a few sweeps pass with the old title
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'custom-title.json'), JSON.stringify({ customTitle: 'Renamed by Dace' }));
  await until(async () => (await s1(base)).title === 'Renamed by Dace', 'the sweep to pick up the new title');
});

test('a rename in the Claude app reaches the page on the next sweep, and wins over the transcript\'s title', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  const dir = path.join(home, '.claude/projects/-w/s1');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir + '.jsonl', jsonl([user('hi'), answer('Done.'), turnEnd]));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'custom-title.json'), JSON.stringify({ customTitle: 'From Claude Code' }));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'Stop', cwd: '/w', last_assistant_message: 'Done.' });
  const file = path.join(home, 'Library/Application Support/Claude/claude-code-sessions/a/b/local_x1.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ sessionId: 'local_x1', cliSessionId: 's1', title: 'From the app' }));
  await until(async () => (await s1(base)).title === 'From the app', 'the sweep to pick up the app\'s title');
  fs.writeFileSync(file, JSON.stringify({ sessionId: 'local_x1', cliSessionId: 's1', title: 'Renamed in the app' }));
  await until(async () => (await s1(base)).title === 'Renamed in the app', 'the sweep to pick up the app rename');
});

test('a subagent whose start the hooks missed is found from its transcript by the sweep, while its session is working', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  assert.deepStrictEqual(await agentIds(base), []);
  const dir = path.join(home, '.claude/projects/-w/s1/subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-a9.jsonl'), jsonl([user('Audit it')]));
  fs.writeFileSync(path.join(dir, 'agent-a8.jsonl'), jsonl([user('Old'), answer('Done.'), turnEnd])); // finished: not adopted
  await until(async () => (await agentIds(base)).join() === 'a9', 'the unannounced subagent to be found');
});

// An agent quiet for minutes mid tool call (af195bdf112f280e9's real tail, test/fixtures/quiet-agent) is still alive.
const QUIET_AGENT = fs.readFileSync(path.join(__dirname, 'fixtures/quiet-agent/agent-af195bdf112f280e9.jsonl'), 'utf8');
const quietFor = (h, file, ms) => { const at = new Date(Date.now() - ms); fs.utimesSync(path.join(h, file), at, at); };
test('a restart brings back an agent that has been quiet for minutes mid tool call', async t => {
  const id = UUID(3), dir = `.claude/projects/-work-3/${id}/subagents`, agent = `${dir}/agent-af195bdf112f280e9.jsonl`;
  // finished agents touched as recently stay gone: one ended its turn, one handed back
  const ended = `${dir}/agent-aended.jsonl`, handed = `${dir}/agent-ahanded.jsonl`;
  const call = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'SubagentHandback', input: {} }] } };
  const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } };
  const base = await serve(t, { ...transcript(id, [user('Run the audits'), answer('Two audits are running.')]), [agent]: QUIET_AGENT,
    [agent.replace('.jsonl', '.meta.json')]: JSON.stringify({ agentType: 'sonnet-implement', description: 'Audit it' }),
    [ended]: jsonl([user('Audit it'), answer('Done.')]), [handed]: jsonl([user('Audit it'), call, result]) },
  h => { for (const f of [agent, ended, handed]) quietFor(h, f, 3 * 60 * 1000); });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id), 'the session to be seeded');
  assert.deepStrictEqual(s.subagents.map(a => [a.id, a.type, a.description]), [['af195bdf112f280e9', 'sonnet-implement', 'Audit it']]);
});
test('the sweep finds a quiet agent the hooks never announced, in a session that is waiting on me', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  const dir = '.claude/projects/-w/s1';
  fs.mkdirSync(path.join(home, dir, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(home, dir + '.jsonl'), jsonl([user('hi'), answer('Should I go on?')]));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'Stop', cwd: '/w', last_assistant_message: 'Should I go on?' });
  assert.strictEqual((await s1(base)).state, 'waiting');
  const agent = `${dir}/subagents/agent-af195bdf112f280e9.jsonl`;
  fs.writeFileSync(path.join(home, agent), QUIET_AGENT);
  quietFor(home, agent, 3 * 60 * 1000);
  await until(async () => (await agentIds(base)).join() === 'af195bdf112f280e9', 'the sweep to find the quiet agent');
  await wait(500); // five sweeps derive the state with the agent in the map
  assert.strictEqual((await s1(base)).state, 'waiting'); // an agent it didn't hand over to doesn't stop it waiting on me
});

test('a background shell task younger than the threshold keeps its session working', async t => {
  let home;
  const base = await serve(t, { [S1_TRANSCRIPT]: jsonl([started('b1')]) }, h => home = h, bg(0.1, 60));
  await post(base, '/event', stopWith(home, SERVER));
  await wait(1000); // ten sweeps, the agent threshold long past
  assert.deepStrictEqual((({ state, note }) => ({ state, note }))(await s1(base)), { state: 'paused', note: 'Waiting on 1 background task' });
});

// The card shows how long each background task has run, from the transcript line that started it.
test('a background task\'s start reaches the page with its description, and goes when the session moves on', async t => {
  let home;
  const at = Date.now() - 5 * 60e3, stamp = new Date(at).toISOString();
  const base = await serve(t, { [S1_TRANSCRIPT]: jsonl([started('b1', at)]) }, h => home = h, bg(0.1, 600));
  await post(base, '/event', stopWith(home, SERVER));
  const s = await until(async () => { const x = await s1(base); return x?.taskStarted && x; }, 'the task\'s start');
  assert.deepStrictEqual([s.tasks, s.taskStarted], [['preview server'], { 'preview server': Date.parse(stamp) }]);
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await until(async () => (await s1(base)).taskStarted === undefined, 'it to go with the tasks');
});

test('a background task open past the threshold with no agent activity waits on me after the sweep, and stays old across turns', async t => {
  let home;
  const base = await serve(t, { [S1_TRANSCRIPT]: jsonl([started('b1')]) }, h => home = h, bg(0.1, 0.5));
  await post(base, '/event', stopWith(home, SERVER));
  assert.strictEqual((await until(() => s1(base), 'the session')).state, 'paused');
  const quiet = await until(async () => { const s = await s1(base); return s.state === 'waiting' && s; }, 'the session to wait on me with no new event');
  assert.strictEqual(quiet.note, 'Finished its turn (1 background task still running)');
  // the same server still open at the next turn's end: it's as old as when it started, so the session waits on me at once
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'more' });
  await post(base, '/event', stopWith(home, SERVER));
  assert.strictEqual((await s1(base)).state, 'waiting');
});

// A task the session's transcript didn't start is decided once: its start line is written before any Stop lists it, so a
// miss stays a miss, and the next Stop doesn't scan the whole transcript again (110 ms for a 175 MB one).
test('a background task the transcript didn\'t start is looked up once, not at every Stop', async t => {
  let home;
  const base = await serve(t, { [S1_TRANSCRIPT]: jsonl([user('go')]) }, h => home = h, bg(0.1, 60));
  await post(base, '/event', stopWith(home, SERVER));
  assert.strictEqual((await s1(base)).state, 'waiting');
  fs.appendFileSync(path.join(home, S1_TRANSCRIPT), jsonl([started('b1')])); // only a second scan could find it now
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'more' });
  await post(base, '/event', stopWith(home, SERVER));
  assert.strictEqual((await s1(base)).state, 'waiting');
});

// A task's age comes from the line in the transcript that started it, not from when this lantern first saw it, so a
// restart (a fresh server) doesn't make a two-hour-old dev server fresh again.
test('a background task the transcript says started two hours ago waits on me at its first Stop on a fresh server', async t => {
  let home;
  const base = await serve(t, { [S1_TRANSCRIPT]: jsonl([started('b1', Date.now() - 2 * 3600 * 1000)]) }, h => home = h, bg(0.1, 30 * 60));
  await post(base, '/event', stopWith(home, SERVER));
  const s = await s1(base);
  assert.deepStrictEqual({ state: s.state, note: s.note, tasks: s.tasks }, { state: 'waiting', note: 'Finished its turn (1 background task still running)', tasks: ['preview server'] });
});

// Dace's 7791 zombie (Oct 20), from his real transcripts (test/fixtures/zombie, text redacted): subagent a3dc4fce41f0fcc8e
// started shell task b2xhvxx4z (a throwaway server on 7791), ended its turn at 19:44:44Z and fired no hook again, and
// Claude Code kept both listed as running in every Stop. Neither wakes the main session: the agent is long finished (not in
// the agents map, its transcript done and quiet) and the shell's start is only in the subagent's transcript. So the turn
// ending at 20:17Z is waiting on Dace, where Lantern showed "Waiting on 1 background task" for 14 hours. bo1p24jsb, the
// main session's own merge job, does count, and its age comes from the transcript line that started it.
test('Stop ignores a finished subagent and the shell task it started (the 7791 zombie), and counts the session\'s own task by its real age', async t => {
  const id = 'c0223694-dbd3-47d3-99d4-c889a060f541', file = `.claude/projects/-Users-user/${id}.jsonl`, fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures/zombie', name), 'utf8');
  const agentFile = `.claude/projects/-Users-user/${id}/subagents/agent-a3dc4fce41f0fcc8e.jsonl`;
  let home;
  const base = await serve(t, { [file]: fixture('main.jsonl'), [agentFile]: fixture('agent-a3dc4fce41f0fcc8e.jsonl') }, h => {
    home = h;
    const ended = new Date(Date.now() - 33 * 60 * 1000); // its last line, 33 minutes before the 20:17Z turn
    fs.utimesSync(path.join(h, agentFile), ended, ended);
  });
  const hook = (hook_event_name, more = {}) => post(base, '/event', { session_id: id, hook_event_name, cwd: '/Users/user', transcript_path: path.join(home, file), ...more });
  const ZOMBIES = [{ id: 'a3dc4fce41f0fcc8e', type: 'subagent', status: 'running', description: 'Spread the moths', agent_type: 'opus-implement' },
    { id: 'b2xhvxx4z', type: 'shell', status: 'running', description: 'Serve the page on 7791', command: './server' }];
  await hook('UserPromptSubmit', { prompt: 'why does this session show as active?' });
  await hook('Stop', { last_assistant_message: 'It was the leftover server.', background_tasks: ZOMBIES });
  const shown = async () => { const s = (await snapshot(base)).sessions.find(x => x.id === id); return { state: s.state, note: s.note, tasks: s.tasks }; };
  assert.deepStrictEqual(await shown(), { state: 'waiting', note: 'Finished its turn', tasks: [] });
  // the session's own merge job still open: started hours ago per its transcript line, so it waits on me at once
  await hook('UserPromptSubmit', { prompt: 'and the merge?' });
  await hook('Stop', { last_assistant_message: 'Merging in the background.', background_tasks: [...ZOMBIES, { id: 'bo1p24jsb', type: 'shell', status: 'running', description: 'Merge it', command: 'gh pr merge' }] });
  const merge = await shown();
  assert.deepStrictEqual(merge, { state: 'waiting', note: 'Finished its turn (1 background task still running)', tasks: ['Merge it'] });
});

// Dace's lantern session (Oct 30, 03:56Z), from its real transcript (test/fixtures/stale-watch, text redacted): a
// `lantern-pr watch` it started at 22:58Z ran on in the background, so every Stop after it listed that task. The demo turn
// that ended at 03:56:34Z, its four agents done, rested as "idle" ("1 background task open for 297m"), as if nothing
// needed Dace. A handover gone stale (no fresh task, no agent heard from lately) is a finished turn, and a watch isn't
// open work at all (see the next test), so this one is a plain finished turn.
test('a turn ending with its four agents done and only its lantern-pr watch open is a plain finished turn (the demo\'s last Stop)', async t => {
  const id = 'c0223694-dbd3-47d3-99d4-c889a060f541', file = `.claude/projects/-Users-user/${id}.jsonl`;
  let home;
  const base = await serve(t, { [file]: fs.readFileSync(path.join(__dirname, 'fixtures/stale-watch/main.jsonl'), 'utf8') }, h => home = h);
  const hook = (hook_event_name, more = {}) => post(base, '/event', { session_id: id, hook_event_name, cwd: '/Users/user', transcript_path: path.join(home, file), ...more });
  const WATCH = { id: 'b9gw2x073', type: 'shell', status: 'running', description: 'Restart the PR watch', command: '~/.local/bin/lantern-pr watch --owner c0223694-dbd3-47d3-99d4-c889a060f541' };
  const DONE = ['a857dddfc67d73b0d', 'a24a93805b473cfe5', 'ae988fa6692044881', 'a6a46cc334a4450fa'].map(a => ({ id: a, type: 'subagent', status: 'completed', description: 'Demo agent', agent_type: 'haiku-lookup' }));
  await hook('UserPromptSubmit', { prompt: 'Another Claude session sent a message' });
  await hook('Stop', { last_assistant_message: 'The demo is over and all four moths have landed.', background_tasks: [WATCH, ...DONE] });
  const s = (await snapshot(base)).sessions.find(x => x.id === id);
  assert.deepStrictEqual({ state: s.state, note: s.note, tasks: s.tasks, waiting: s.waitingSince > 0 },
    { state: 'waiting', note: 'Finished its turn', tasks: [], waiting: true });
});

// The same session restarts its `lantern-pr watch` each time it exits, so the watch is nearly always fresh, and every turn
// it ended read as paused ("Waiting on 1 background task") with its moth in the air while it waited on Dace. A watch is a
// standing listener for the session's PRs, not work the turn handed over: it doesn't count, fresh or not. Matched on the
// command the Stop lists, so a dev server started a moment ago still keeps its session paused.
test('a fresh lantern-pr watch isn\'t open work: a turn ending with only that running is a finished turn', async t => {
  let home;
  const base = await serve(t, { [S1_TRANSCRIPT]: jsonl([started('bw1'), started('b1')]) }, h => home = h);
  const watch = { id: 'bw1', type: 'shell', status: 'running', description: 'Restart the PR watch', command: '~/.local/bin/lantern-pr watch --owner s1' };
  await post(base, '/event', stopWith(home, watch));
  const s = await s1(base);
  assert.deepStrictEqual({ state: s.state, note: s.note, tasks: s.tasks }, { state: 'waiting', note: 'Finished its turn', tasks: [] });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'and a preview' });
  await post(base, '/event', stopWith(home, watch, SERVER));
  const both = await s1(base);
  assert.deepStrictEqual({ state: both.state, note: both.note, tasks: both.tasks }, { state: 'paused', note: 'Waiting on 1 background task', tasks: ['preview server'] });
});

// Dace's jwt session (Nov 2, 18:44Z), from its real transcript (test/fixtures/jwt-watch, text redacted): its watch exited
// with a merge, it restarted `lantern-pr watch --owner <its id>` (bare, on PATH) and ended the turn after closing the
// ticket, with nothing else open. The app (main, before #234) showed it paused, "Waiting on 1 background task". Shifted so
// the restarted watch is ten minutes old, well inside TASK_FRESH_MS: it's a finished turn when seeded and on its Stop.
test('jwt\'s restarted lantern-pr watch leaves its finished turn waiting, seeded and on its Stop', async t => {
  const id = '61917df1-4b2c-4e20-b413-cc6c479afa20', file = `.claude/projects/-Users-user-work-extension/${id}.jsonl`;
  const text = fs.readFileSync(path.join(__dirname, 'fixtures/jwt-watch/main.jsonl'), 'utf8');
  const shift = Date.now() - 10 * 60 * 1000 - Date.parse('2026-11-02T18:44:40.988Z'); // the watch's launch
  let home;
  const base = await serve(t, { [file]: text.replace(/"timestamp":"([^"]+)"/g, (_, at) => `"timestamp":"${new Date(Date.parse(at) + shift).toISOString()}"`) }, h => home = h);
  const shown = async () => { const s = (await snapshot(base)).sessions.find(x => x.id === id); return s && { state: s.state, note: s.note }; };
  assert.deepStrictEqual(await until(shown, 'jwt to be seeded'), { state: 'waiting', note: 'Finished its turn, waiting for you' });
  const hook = (hook_event_name, more = {}) => post(base, '/event', { session_id: id, hook_event_name, cwd: '/Users/user/work/extension', transcript_path: path.join(home, file), ...more });
  await hook('UserPromptSubmit', { prompt: 'Another Claude session sent a message' });
  await hook('Stop', { last_assistant_message: 'PRO-1 is done.', background_tasks: [{ id: 'b11tuchz2', type: 'shell', status: 'running', description: 'Restart the PR watcher for owned PRs', command: `lantern-pr watch --owner ${id}` }] });
  assert.deepStrictEqual(await shown(), { state: 'waiting', note: 'Finished its turn' });
});

// Dace's jwt session (Oct 20, 21:03Z), from its real transcript (test/fixtures/jwt, text redacted): a turn ended with
// background agents still running (turn_duration's pendingBackgroundAgentCount 6; the compaction's task_status lines name
// five running), then he ran /compact. PostCompact (manual) and the SessionStart (source compact) after every compaction
// both landed the moth as idle, and nothing brought it back while the agents worked. They now check instead: Claude Code
// says busy (agents pending), the agents are alive, so it's still waiting on them.
test('a manual /compact while agents run leaves the session paused on them (the jwt compaction)', async t => {
  const id = '61917df1-4b2c-4e20-b413-cc6c479afa20', file = `.claude/projects/-Users-user-work-project/${id}.jsonl`;
  const running = ['ab48c6bbdab5b2cef', 'a1a58c2621ca3b061', 'a4845b0c0d3254c53', 'a1172ab480410edb2', 'aa05709913f843fbc'], done = 'ae931c800df033296';
  let home;
  const base = await serve(t, {
    [file]: fs.readFileSync(path.join(__dirname, 'fixtures/jwt', `${id}.jsonl`), 'utf8'),
    [`.claude/sessions/${process.pid}.json`]: JSON.stringify({ pid: process.pid, sessionId: id, cwd: '/Users/user/work/project', kind: 'interactive', entrypoint: 'cli', status: 'busy' }),
  }, h => home = h);
  const hook = (hook_event_name, more = {}) => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(process.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name, cwd: '/Users/user/work/project', transcript_path: path.join(home, file), ...more }) });
  const shown = async () => { const s = (await snapshot(base)).sessions.find(x => x.id === id); return [s.state, s.note]; };
  await hook('UserPromptSubmit', { prompt: 'run the audits' });
  for (const a of [...running, done]) await hook('SubagentStart', { agent_id: a, agent_type: 'opus-audit' });
  await hook('SubagentStop', { agent_id: done, agent_type: 'opus-audit' });
  await hook('Stop', { last_assistant_message: 'Five audits are running.', background_tasks: [...running.map(a => ({ id: a, type: 'subagent', status: 'running', description: 'Audit', agent_type: 'opus-audit' })),
    { id: done, type: 'subagent', status: 'completed', description: 'Audit', agent_type: 'opus-audit' }] });
  assert.deepStrictEqual(await shown(), ['paused', 'Waiting on 5 agents']);
  await hook('PreCompact', { trigger: 'manual' });
  assert.deepStrictEqual((await shown())[0], 'working');
  await hook('PostCompact', { trigger: 'manual' });
  assert.deepStrictEqual(await shown(), ['paused', 'Waiting on 5 agents']);
  await hook('SessionStart', { source: 'compact' });
  assert.deepStrictEqual(await shown(), ['paused', 'Waiting on 5 agents']);
  // "shell" is Claude Code idle with a background shell task running: no turn, but work is still pending, so it stays paused
  fs.writeFileSync(path.join(home, `.claude/sessions/${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, cwd: '/Users/user/work/project', status: 'shell' }));
  await hook('SessionStart', { source: 'compact' });
  assert.deepStrictEqual(await shown(), ['paused', 'Waiting on 5 agents']);
  // a later turn whose Stop never reached the lantern, then a compaction: Claude Code's status says idle (no turn, nothing
  // pending), which is definitive, so the check lands it rather than leaving it working
  await hook('UserPromptSubmit', { prompt: 'ok resume' });
  fs.writeFileSync(path.join(home, `.claude/sessions/${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, cwd: '/Users/user/work/project', status: 'idle' }));
  await hook('SessionStart', { source: 'compact' });
  assert.deepStrictEqual((await shown())[0], 'idle');
});

// An Esc interrupt fires no Stop, and a /compact cancelled before it reported back sends no PostCompact: Claude Code's
// status turns idle while Lantern still says working. The sweep looks once the hooks have been quiet past their usual lag
// (LANTERN_STATUS_LAG_SECONDS) and lands it; while the status says busy (a turn, or a /compact still running) it leaves it.
// The transcript only has to exist, since the status file points at it (it's the real desktop interrupt tail from
// test/fixtures/desktop-turns.jsonl, which only seeding reads).
test('a working session lands once Claude Code says idle (or shell) and the hooks have gone quiet: an Esc interrupt, a cancelled /compact', async t => {
  const tails = {}; let name;
  for (const line of fs.readFileSync(path.join(__dirname, 'fixtures/desktop-turns.jsonl'), 'utf8').trim().split('\n')) {
    const j = JSON.parse(line);
    if (j.__case) tails[name = j.__case] = []; else tails[name].push(line);
  }
  const id = UUID(4), file = `.claude/projects/-Users-user/${id}.jsonl`, status = `.claude/sessions/${process.pid}.json`;
  const setStatus = (h, st) => fs.writeFileSync(path.join(h, status), JSON.stringify({ pid: process.pid, sessionId: id, cwd: '/Users/user', status: st }));
  let home;
  const base = await serve(t, { [file]: tails.interrupted.join('\n') + '\n', [status]: '' }, h => { home = h; setStatus(h, 'busy'); },
    { LANTERN_SWEEP_SECONDS: '0.1', LANTERN_STATUS_LAG_SECONDS: '2' });
  const hook = ev => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(process.pid) },
    body: JSON.stringify({ session_id: id, cwd: '/Users/user', transcript_path: path.join(home, file), ...ev }) });
  const state = async () => (await snapshot(base)).sessions.find(s => s.id === id).state;
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  await wait(2500); // past the lag, Claude Code busy: still working
  assert.strictEqual(await state(), 'working');
  await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} });
  setStatus(home, 'idle'); // Esc: no Stop comes
  await wait(500); // five sweeps, inside the lag
  assert.strictEqual(await state(), 'working', 'within the lag a Stop may still be on its way');
  await until(async () => await state() === 'idle', 'the sweep to land the interrupted turn');
  // the same Esc with a background shell task running (a preview server, say): Claude Code's status is "shell", idle plus
  // that task, not "idle", and it lands the same way
  setStatus(home, 'busy');
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go again' });
  await wait(2500);
  assert.strictEqual(await state(), 'working');
  setStatus(home, 'shell');
  await until(async () => await state() === 'idle', 'the sweep to land an interrupt with a background shell running');
  // a turn that ended paused on a background agent, then a new prompt and an Esc: "shell" means no turn, but the agent is
  // still working, so it goes back to waiting on it rather than dropping to idle
  await hook({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'opus-audit' });
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Auditing.', background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: 'Audit', agent_type: 'opus-audit' }] });
  const shown = async () => { const s = (await snapshot(base)).sessions.find(x => x.id === id); return [s.state, s.note]; };
  assert.deepStrictEqual(await shown(), ['paused', 'Waiting on 1 agent']);
  setStatus(home, 'busy');
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'and?' });
  await wait(2500);
  assert.strictEqual(await state(), 'working');
  setStatus(home, 'shell');
  await until(async () => (await state()) !== 'working', 'the sweep to land the interrupted turn');
  assert.deepStrictEqual(await shown(), ['paused', 'Waiting on 1 agent']);
  // a /compact cancelled before it reported back: the same look lands it
  setStatus(home, 'busy');
  await hook({ hook_event_name: 'PreCompact', trigger: 'manual' });
  await wait(2500); // past the lag, the compaction still running (busy): not landed
  assert.strictEqual(await state(), 'working');
  setStatus(home, 'idle');
  await until(async () => await state() === 'idle', 'the sweep to land the cancelled compaction');
});

// A process that ended leaves its last status file behind. Here the session ran in two processes; the one that said idle
// ends, and the one still running has no status file: nothing alive says idle, so it stays working.
test('an ended process\'s leftover idle status doesn\'t land a session still running elsewhere', async t => {
  const proc = spawn('sleep', ['60']);
  t.after(() => proc.kill());
  const id = UUID(6), file = `.claude/projects/-Users-user/${id}.jsonl`, status = `.claude/sessions/${proc.pid}.json`;
  const setStatus = (h, st) => fs.writeFileSync(path.join(h, status), JSON.stringify({ pid: proc.pid, sessionId: id, cwd: '/Users/user', status: st }));
  let home;
  const base = await serve(t, { [file]: jsonl([user('go')]), [status]: '' }, h => { home = h; setStatus(h, 'busy'); },
    { LANTERN_SWEEP_SECONDS: '0.1', LANTERN_STATUS_LAG_SECONDS: '1' });
  const hook = (pid, ev) => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(pid) },
    body: JSON.stringify({ session_id: id, cwd: '/Users/user', transcript_path: path.join(home, file), ...ev }) });
  const shown = async () => (await snapshot(base)).sessions.find(s => s.id === id);
  await hook(proc.pid, { hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  await hook(process.pid, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }); // the other process, no status file
  await wait(1500); // past the lag
  // Its last word, then it ends, all while the server is stopped: a sweep between the two would see a live process saying idle.
  t.server.kill('SIGSTOP');
  setStatus(home, 'idle');
  const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone;
  t.server.kill('SIGCONT');
  await until(async () => (await shown()).pids.join() === String(process.pid), 'the sweep to drop the ended process');
  assert.strictEqual((await shown()).state, 'working');
});

// Every way a run of hook events leaves a session's state, note and waitingSince, as one table: the events in order, then
// what the page shows. Each row runs as its own session on one server. test/STATES.md lists these rows beside every other
// case that decides what a session shows (time, processes, restarts), and test/states.test.js keeps the two in step.
const ev = (hook_event_name, more = {}) => ({ hook_event_name, cwd: '/w', ...more });
const STOP = ev('Stop', { last_assistant_message: 'Done.' }), ASK = ev('Stop', { last_assistant_message: 'Should I merge it?' });
// the table's server points transcript_path at a transcript that started b1
const TASK = { background_tasks: [SERVER], transcript_path: '' }, UPS = ev('UserPromptSubmit', { prompt: 'go' });
const P1 = '6af18942-63c0-492b-b1ed-970d71ebe4ad', P2 = '77b5c98f-e092-40dd-8a2d-be5f73cbd3c3';
const watch = command => ({ background_tasks: [{ ...SERVER, description: 'Watch the PR', command }], transcript_path: '' });
// an agent the session handed over to: its hook puts it in the agents map, and the Stop lists it as running
const AGENT = ev('PreToolUse', { agent_id: 'a1', agent_type: 'sonnet-implement', tool_name: 'Read', tool_input: {} });
const AGENT_TASK = { background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: 'Audit it' }] };
const NUDGE = ev('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting' });
// a permission's prompt notification, 6 s on if the dialog is still open: Notification hooks never carry agent_id, an agent's included
const NOTE_PERM = ev('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
const AGENT_ASKS = { ...AGENT, hook_event_name: 'PermissionRequest', tool_name: 'Bash' }, AGENT_DONE = { ...AGENT, hook_event_name: 'PostToolUse', tool_name: 'Bash' };
const STATE_TABLE = [
  ['a prompt', [UPS], 'working', ''],
  ['a tool call', [ev('PreToolUse', { tool_name: 'Read', tool_input: {} })], 'working', ''],
  ['a finished turn', [UPS, STOP], 'waiting', 'Finished its turn'],
  ['a turn ending on a question', [UPS, ASK], 'waiting', 'Asks: Should I merge it?'],
  ['a turn ending with a task running', [UPS, { ...STOP, ...TASK }], 'paused', 'Waiting on 1 background task'],
  ['a question with a task running', [UPS, { ...ASK, ...TASK }], 'waiting', 'Asks: Should I merge it? (1 background task still running)'],
  ['an API error', [UPS, ev('StopFailure')], 'waiting', 'Turn ended with an API error'],
  ['a permission request', [UPS, ev('PermissionRequest', { tool_name: 'Bash' })], 'waiting', 'Wants permission to use Bash'],
  ['a permission prompt', [UPS, ev('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' })], 'waiting', 'Claude needs your permission'],
  ['an idle nudge after a turn', [UPS, STOP, ev('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting' })], 'waiting', 'Claude is waiting'],
  ['an idle nudge while waiting on a task', [UPS, { ...STOP, ...TASK }, ev('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting' })], 'paused', 'Waiting on 1 background task'],
  ['some other notification', [UPS, STOP, ev('Notification', { notification_type: 'auth_success', message: 'Signed in' })], 'waiting', 'Finished its turn'],
  ['a tool call after a permission request', [UPS, ev('PermissionRequest', { tool_name: 'Bash' }), ev('PostToolUse', { tool_name: 'Bash' })], 'working', ''],
  ['a new prompt after waiting on a task', [UPS, { ...STOP, ...TASK }, UPS], 'working', ''],
  ['a subagent firing while waiting on a task', [UPS, { ...STOP, ...TASK }, { ...agentTool, cwd: '/w' }], 'paused', 'Waiting on 1 background task'],
  ['a subagent firing after a finished turn', [UPS, STOP, { ...agentTool, cwd: '/w' }], 'waiting', 'Finished its turn'],
  ['a session start', [ev('SessionStart', { source: 'startup' })], 'idle', undefined],
  ['a session start after a turn', [UPS, STOP, ev('SessionStart', { source: 'resume' })], 'idle', 'Finished its turn'],
  ['a manual compact, started', [UPS, STOP, ev('PreCompact', { trigger: 'manual' })], 'working', 'Finished its turn'],
  ['a manual compact, done', [UPS, STOP, ev('PreCompact', { trigger: 'manual' }), ev('PostCompact', { trigger: 'manual' })], 'idle', ''],
  ['an automatic compact mid-turn', [UPS, ev('PreCompact', { trigger: 'auto' }), ev('PostCompact', { trigger: 'auto' })], 'working', ''],
  ['an automatic compact mid-turn, then its session start', [UPS, ev('PreCompact', { trigger: 'auto' }), ev('PostCompact', { trigger: 'auto' }), ev('SessionStart', { source: 'compact' })], 'working', ''],
  ['a manual compact, then its session start', [UPS, STOP, ev('PreCompact', { trigger: 'manual' }), ev('PostCompact', { trigger: 'manual' }), ev('SessionStart', { source: 'compact' })], 'idle', ''],
  ['a manual compact while waiting on a task', [UPS, { ...STOP, ...TASK }, ev('PreCompact', { trigger: 'manual' }), ev('PostCompact', { trigger: 'manual' }), ev('SessionStart', { source: 'compact' })], 'paused', 'Waiting on 1 background task'],
  // a /compact that never reports back (Esc, or it failed): the next turn takes over, as it always did before
  ['a lost manual compact, then a turn', [UPS, STOP, ev('PreCompact', { trigger: 'manual' }), UPS, STOP], 'waiting', 'Finished its turn'],
  ['a lost manual compact, then a question', [UPS, STOP, ev('PreCompact', { trigger: 'manual' }), UPS, ASK], 'waiting', 'Asks: Should I merge it?'],
  ['a lost manual compact, then a permission request', [UPS, STOP, ev('PreCompact', { trigger: 'manual' }), UPS, ev('PermissionRequest', { tool_name: 'Bash' })], 'waiting', 'Wants permission to use Bash'],
  ['a lost manual compact while waiting on a task, then an idle nudge', [UPS, { ...STOP, ...TASK }, ev('PreCompact', { trigger: 'manual' }), ev('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting' })], 'paused', 'Waiting on 1 background task'],
  // a /compact answers whatever the session was waiting on, an idle nudge included
  ['a manual compact after an idle nudge', [UPS, STOP, ev('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting' }), ev('PreCompact', { trigger: 'manual' }), ev('PostCompact', { trigger: 'manual' }), ev('SessionStart', { source: 'compact' })], 'idle', ''],
  // jwt, Oct 20: the turn of prompt 6af18942 ended at 20:57:05.852Z and a queued prompt (77b5c98f) started 50 ms later;
  // both hooks are posted async, so the old turn's Stop can land after the new prompt
  ['a late Stop from the turn before', [{ ...UPS, prompt_id: P1 }, { ...UPS, prompt_id: P2 }, { ...STOP, prompt_id: P1 }], 'working', ''],
  ['a late API error from the turn before', [{ ...UPS, prompt_id: P1 }, { ...UPS, prompt_id: P2 }, ev('StopFailure', { prompt_id: P1 })], 'working', ''],
  ['the new turn\'s own Stop', [{ ...UPS, prompt_id: P1 }, { ...UPS, prompt_id: P2 }, { ...STOP, prompt_id: P1 }, { ...ASK, prompt_id: P2 }], 'waiting', 'Asks: Should I merge it?'],
  ['a Stop from a prompt whose UPS was lost', [{ ...UPS, prompt_id: P1 }, { ...STOP, prompt_id: P2 }], 'waiting', 'Finished its turn'],
  ['a Stop with no prompt_id after a prompt with one', [{ ...UPS, prompt_id: P1 }, STOP], 'waiting', 'Finished its turn'],
  ['a Stop with no prompt seen (a restart mid-turn)', [ev('PreToolUse', { tool_name: 'Read', tool_input: {} }), { ...STOP, prompt_id: P1 }], 'waiting', 'Finished its turn'],
  ['an automatic compact after a turn', [UPS, STOP, ev('PreCompact', { trigger: 'auto' }), ev('PostCompact', { trigger: 'auto' })], 'waiting', 'Finished its turn'],
  ['a turn ending with an agent running', [UPS, AGENT, { ...STOP, ...AGENT_TASK }], 'paused', 'Waiting on 1 agent'],
  ['a question with an agent running', [UPS, AGENT, { ...ASK, ...AGENT_TASK }], 'waiting', 'Asks: Should I merge it? (1 agent still running)'],
  ['a Stop listing an agent that already finished', [UPS, { ...STOP, ...AGENT_TASK }], 'waiting', 'Finished its turn'],
  ['a Stop listing a task the session didn\'t start', [UPS, { ...STOP, background_tasks: [{ ...SERVER, id: 'b9' }], transcript_path: '' }], 'waiting', 'Finished its turn'],
  ['a turn ending with a lantern-pr watch running', [UPS, { ...STOP, ...watch('lantern-pr watch --owner x') }], 'waiting', 'Finished its turn'],
  ['a turn ending with a firefly watch running', [UPS, { ...STOP, ...watch('firefly watch --owner x') }], 'waiting', 'Finished its turn'],
  ['a turn ending with a firefly watch run by its full path', [UPS, { ...STOP, ...watch('/Users/me/.local/bin/firefly watch --owner x') }], 'waiting', 'Finished its turn'],
  ['a turn ending with a lantern-pr watch run by its full path', [UPS, { ...STOP, ...watch('/Users/me/.local/bin/lantern-pr watch --owner x') }], 'waiting', 'Finished its turn'],
  ['a subagent asking for permission', [UPS, { ...AGENT, hook_event_name: 'PermissionRequest', tool_name: 'Bash' }], 'waiting', 'Wants permission to use Bash'],
  ['a question in a dialog', [UPS, ev('Notification', { notification_type: 'elicitation_dialog', message: 'Pick one' })], 'waiting', 'Pick one'],
  ['an idle nudge after a manual compact', [UPS, STOP, ev('PreCompact', { trigger: 'manual' }), ev('PostCompact', { trigger: 'manual' }), NUDGE], 'waiting', 'Claude is waiting'],
  ['an idle nudge after a lost manual compact', [UPS, STOP, ev('PreCompact', { trigger: 'manual' }), NUDGE], 'waiting', 'Claude is waiting'],
  // an agent working again after it asked for me means I answered: the session goes back to what it was doing
  ['a subagent working again after its permission was granted, mid-turn', [UPS, AGENT_ASKS, AGENT_DONE], 'working', ''],
  ['a background agent working again after its permission was granted', [UPS, AGENT, { ...STOP, ...AGENT_TASK }, AGENT_ASKS, AGENT_DONE], 'paused', 'Waiting on 1 agent'],
  ['a subagent\'s permission and its prompt, then it works again', [UPS, AGENT_ASKS, NOTE_PERM, AGENT_DONE], 'working', ''],
  // only its own wait: the main thread asking stays asked, whichever came first
  ['a subagent working while the main thread waits on a permission', [UPS, AGENT, ev('PermissionRequest', { tool_name: 'Bash' }), AGENT_DONE], 'waiting', 'Wants permission to use Bash'],
  ['a subagent granted while the main thread waits on its own permission', [UPS, ev('PermissionRequest', { tool_name: 'Edit' }), AGENT_ASKS, AGENT_DONE], 'waiting', 'Wants permission to use Edit'],
  ['a subagent granted, then the main thread asks', [UPS, AGENT_ASKS, ev('PermissionRequest', { tool_name: 'Edit' }), AGENT_DONE], 'waiting', 'Wants permission to use Edit'],
];
// Rows where what the session shows now looks wrong: each says what it should show, and runs as a todo until it's fixed.
const SUSPECTED = [
];
async function stateRows(t, rows) {
  let home;
  const base = await serve(t, { [S1_TRANSCRIPT]: jsonl([started('b1')]) }, h => home = h);
  for (const [name, events] of rows) for (const e of events) await post(base, '/event', { ...e, session_id: name, ...('transcript_path' in e ? { transcript_path: path.join(home, S1_TRANSCRIPT) } : {}) });
  const sessions = (await snapshot(base)).sessions;
  const got = rows.map(([name]) => { const s = sessions.find(x => x.id === name); return [name, s.state, s.note, s.state === 'waiting' ? s.waitingSince > 0 : s.waitingSince]; });
  assert.deepStrictEqual(got, rows.map(([name, , state, note]) => [name, state, note, state === 'waiting' ? true : 0]));
}
test('the state table: what each run of hook events leaves a session showing', t => stateRows(t, STATE_TABLE));
for (const row of SUSPECTED) test.todo(`the state table, suspected bug: ${row[0]}`, t => stateRows(t, [row]));

// What an open page receives after its first load: the SSE blocks sent while `during(blocks)` runs, then 600ms more (the
// quiet that "nothing else was sent" assertions need; anything that must arrive waits for it inside `during`).
async function streamed(base, during) {
  const blocks = [], opening = [];
  let text = '', ready;
  const first = new Promise(r => ready = r);
  const req = http.get(base + '/events', res => res.on('data', chunk => {
    text += chunk;
    const parts = text.split('\n\n'); text = parts.pop();
    if (!ready.done) { opening.push(...parts); if (parts.some(b => !b.includes('event:') && b.startsWith('data:'))) { ready.done = true; ready(); } return; }
    blocks.push(...parts);
  }));
  await first;
  await during(blocks);
  await wait(600);
  req.destroy();
  return Object.assign(blocks, { opening }); // `opening` is the first load's burst
}
// The server also sends snapshots of its own (its startup pass sends one about 1.5s after seeding, which a slow machine
// reaches mid-test), so these tests follow one session's tool-call count through the snapshots rather than counting them.
const ticksSeen = (blocks, id) => blocks.filter(b => b.startsWith('data:')).map(b => JSON.parse(b.slice(5)).find(s => s.id === id)?.ticks).filter(Boolean);
const toolCall = id => ({ session_id: id, hook_event_name: 'PreToolUse', cwd: '/work', tool_name: 'Read', tool_input: { file_path: '/work/a' } });
// The server sends one snapshot 150ms after the first change of a burst, and changes inside that window join it. So a burst
// shows up in one snapshot per 150ms it took, plus one if a window someone else opened was already running when it began.
// Snapshots from outside the burst repeat a count already seen, so the distinct counts are the burst's own snapshots.
test('a burst of hook events reaches the page as one snapshot per coalescing window, not one per event', async t => {
  const base = await serve(t);
  let took;
  const blocks = await streamed(base, async blocks => {
    const began = Date.now();
    await Promise.all(Array.from({ length: 10 }, () => post(base, '/event', toolCall(UUID(1)))));
    took = Date.now() - began;
    await until(() => ticksSeen(blocks, UUID(1)).includes(10), 'a snapshot with all 10 tool calls');
  });
  const counts = [...new Set(ticksSeen(blocks, UUID(1)))];
  assert.ok(counts.length <= 2 + Math.floor(took / 150), `the burst of 10 events that took ${took}ms reached the page in ${counts.length} snapshots: ${counts}`);
});
test('the PR lists are sent when they change, not with every snapshot', async t => {
  const base = await serve(t);
  const blocks = await streamed(base, async blocks => {
    await post(base, '/event', toolCall(UUID(1)));
    await until(() => ticksSeen(blocks, UUID(1)).includes(1), 'the first event\'s snapshot');
    await post(base, '/event', toolCall(UUID(1)));
    await until(() => ticksSeen(blocks, UUID(1)).includes(2), 'the second event\'s snapshot');
  });
  assert.deepStrictEqual(blocks.filter(b => /^event: (reviews|stale)/.test(b)), []);
});

// A badge earned live goes out once as `event: badge`, for the page's flash: not again when it's earned again that day,
// not when an earlier day had it (see the next test), and never in a page's opening burst (a reload or reconnect). Ten agents in one session earn Hive Mind.
test('a badge earned live reaches open pages once, and never on reconnect', async t => {
  const base = await serve(t), agent = n => ({ ...toolCall(UUID(1)), agent_id: `agent-${n}` });
  const badges = blocks => blocks.filter(b => b.startsWith('event: badge'));
  const first = await streamed(base, async () => {
    await Promise.all(Array.from({ length: 10 }, (_, n) => post(base, '/event', agent(n))));
    await wait(300);
    await post(base, '/event', agent(10)); // still ten or more: earned again, today already has it
  });
  assert.deepStrictEqual(badges(first), ['event: badge\ndata: {"id":"hive_mind"}']);
  const again = await streamed(base, () => post(base, '/event', agent(11)));
  assert.deepStrictEqual([...badges(again.opening), ...badges(again)], []);
});

// One session messaging another (SendMessage) goes out as `event: message` with both ids and no text, for the pages'
// spark. Claude Code lists running sessions in sessions/<pid>.json with their name and socket; `to` names one or the
// other. A message to the session's own subagent (its id), or to a session Lantern doesn't have, sends nothing.
test('a SendMessage to a peer session, by socket or by name, reaches the pages as a message between their ids', async t => {
  const peer = (pid, id, name) => JSON.stringify({ pid, sessionId: id, cwd: '/work', name, messagingSocketPath: `/tmp/cc-socks/${pid}.sock` });
  const base = await serve(t, { '.claude/sessions/111.json': peer(111, UUID(1), 'jwt'), '.claude/sessions/222.json': peer(222, UUID(2), 'lantern'),
    '.claude/sessions/333.json': peer(333, UUID(3), 'gone') });
  const sent = (id, to) => post(base, '/event', { session_id: id, hook_event_name: 'PostToolUse', cwd: '/work', tool_name: 'SendMessage', tool_input: { to, summary: 's', message: 'secret' }, tool_response: {} });
  const messages = blocks => blocks.filter(b => b.startsWith('event: message')).map(b => JSON.parse(b.match(/^data: (.*)$/m)[1]));
  await post(base, '/event', toolCall(UUID(1)));
  await post(base, '/event', toolCall(UUID(2)));
  const blocks = await streamed(base, async () => {
    await sent(UUID(1), 'uds:/tmp/cc-socks/222.sock');
    await sent(UUID(2), 'JWT');
    await sent(UUID(1), 'a0144a7d328071f59'); // its own subagent
    await sent(UUID(1), 'gone'); // listed, but not a session Lantern has
    await sent(UUID(1), 'jwt'); // itself
  });
  assert.deepStrictEqual(messages(blocks), [{ from: UUID(1), to: UUID(2) }, { from: UUID(2), to: UUID(1) }]);
  assert.ok(!blocks.some(b => b.startsWith('event: message') && b.includes('secret')));
});

// An agent's parent is the agent that started it, from its meta file's parentAgentId (Claude Code writes it for every agent
// an agent started, and leaves it out for the session's own). Both readers set it: the hooks' and the sweep's.
test('each subagent names the agent that started it, or none for the session\'s own', async t => {
  const meta = parent => JSON.stringify({ agentType: 'opus-implement', description: 'Build it', spawnDepth: parent ? 2 : 1, ...(parent && { parentAgentId: parent }) });
  const dir = '.claude/projects/-w/s1/subagents';
  let home;
  const base = await serve(t, { [`${dir}/agent-a1.meta.json`]: meta(), [`${dir}/agent-a2.meta.json`]: meta('a1'), [`${dir}/agent-a3.meta.json`]: meta('a1'),
    [`${dir}/agent-a3.jsonl`]: jsonl([user('Seeded from its transcript')]) }, h => home = h, agentEnv(600));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  for (const a of ['a1', 'a2']) await agentFire(base, home, { ...agentTool, agent_id: a });
  const parents = async () => Object.fromEntries((await s1(base)).subagents.map(a => [a.id, a.parent ?? null]));
  assert.deepStrictEqual(await until(async () => { const p = await parents(); return p.a2 && p.a3 && p; }, 'the meta files to be read'), { a1: null, a2: 'a1', a3: 'a1' });
});

// A session and its own agents messaging each other go out as `event: message` too, an agent named "<session>/<agent>":
// a SendMessage to an agent's id or to "main", and an agent's report (SubagentHandback, or SubagentStop for the ones that
// don't hand back) reaching whoever started it. A message to an agent the session doesn't have sends nothing.
test('messages between a session and its agents, and their reports, reach the pages naming the agents', async t => {
  const dir = '.claude/projects/-w/s1/subagents', meta = parent => JSON.stringify({ agentType: 'x', description: 'd', ...(parent && { parentAgentId: parent }) });
  let home;
  const base = await serve(t, { [`${dir}/agent-a1.meta.json`]: meta(), [`${dir}/agent-a2.meta.json`]: meta('a1') }, h => home = h, agentEnv(600));
  const fire = ev => agentFire(base, home, { session_id: 's1', cwd: '/w', ...ev });
  const send = (to, agent_id) => fire({ hook_event_name: 'PostToolUse', tool_name: 'SendMessage', tool_input: { to, message: 'secret' }, tool_response: {}, ...(agent_id && { agent_id }) });
  await fire({ hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  for (const a of ['a1', 'a2']) await fire({ ...agentTool, agent_id: a });
  await until(async () => (await s1(base)).subagents.find(a => a.id === 'a2')?.parent === 'a1', 'a2\'s parent to be read');
  const messages = blocks => blocks.filter(b => b.startsWith('event: message')).map(b => JSON.parse(b.match(/^data: (.*)$/m)[1]));
  const blocks = await streamed(base, async () => {
    await send('a1'); // the session to its agent
    await send('a2', 'a1'); // an agent to the agent it started
    await send('main', 'a2'); // an agent to the session
    await send('a9'); // no such agent
    await fire({ hook_event_name: 'PreToolUse', agent_id: 'a2', tool_name: 'SubagentHandback', tool_input: { message: 'secret' } }); // back to a1
    await fire({ hook_event_name: 'SubagentStop', agent_id: 'a1' }); // back to the session
  });
  assert.deepStrictEqual(messages(blocks), [{ from: 's1', to: 's1/a1' }, { from: 's1/a1', to: 's1/a2' }, { from: 's1/a2', to: 's1' },
    { from: 's1/a2', to: 's1/a1' }, { from: 's1/a1', to: 's1' }]);
  assert.ok(!blocks.some(b => b.startsWith('event: message') && b.includes('secret')));
});

// The swarm is for the first time a badge is ever earned. Hive Mind earned yesterday: earning it again today plays nothing,
// but it still gets its row and shows in the stats panel's week (/stats) next to yesterday's.
test('a badge earned on an earlier day gets no flash, but still lands in the stats', async t => {
  const dayOf = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const ago = new Date(Date.now() - 86400000);
  let home;
  const base = await serve(t, { 'data/stats.sqlite': statsLog([['server', null, ago.getTime(), ago.getTime() + 1000]],
    `INSERT INTO achievements (id, day, time) VALUES ('hive_mind', '${dayOf(ago)}', ${ago.getTime()});`) }, h => home = h);
  const blocks = await streamed(base, () => Promise.all(Array.from({ length: 10 }, (_, n) => post(base, '/event', { ...toolCall(UUID(1)), agent_id: `agent-${n}` }))));
  assert.deepStrictEqual(blocks.filter(b => b.startsWith('event: badge')), []);
  await until(async () => (await (await fetch(base + '/stats')).json()).achievements.filter(a => a[0] === 'hive_mind').map(a => a[1]).length === 2, 'both days of Hive Mind in the stats');
});

// Transcripts on disk, for the seeding cases: one JSON object per line.
const UUID = n => `0000000${n}-0000-4000-8000-000000000000`;
const jsonl = lines => lines.map(l => JSON.stringify(l)).join('\n') + '\n';
const transcript = (id, lines) => ({ [`.claude/projects/-work-${id.slice(7, 8)}/${id}.jsonl`]: jsonl(lines) });
const user = text => ({ type: 'user', cwd: '/work', message: { role: 'user', content: text } });
const answer = text => ({ type: 'assistant', cwd: '/work', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const turnEnd = { type: 'system', subtype: 'turn_duration', cwd: '/work' };

test('a seeded session brings back the plain sentences from its whole transcript, not just the last turn', t => replay(t, 'seed-prose', {
  ...transcript(UUID(3), [user('Look at the glow'), answer('The glow sits a little higher on the paper than before.'), turnEnd,
    user('And the moths?'), answer('Every moth now lands where the light is warmest on the paper.'), turnEnd]),
}));
// the newest transcripts, ended ones too, give the pages a shared pool of sentences, unless lanternText is off
const recent = () => ({
  ...transcript(UUID(4), [user('Look'), answer('The glow sits a little higher on the paper than before.'), turnEnd]),
  ...transcript(UUID(5), [user('Go'), answer('Every moth now lands where the light is warmest on the paper.'), turnEnd]),
});
test('with little to draw on, the pool reads further back than the newest eight transcripts', t => replay(t, 'prose-pool-deep',
  Object.assign({}, ...["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].map((w, i) => transcript(UUID(i), [user('Go'), answer(`The glow on the paper settles at row ${w} tonight.`), turnEnd])))));
test('the newest transcripts fill a shared pool of sentences for the pages', t => replay(t, 'prose-pool', recent()));
// It waits for the two transcripts to be seeded before posting, so the hook's session lands after them in every run.
test('with session text off nothing is filtered or read; turning them on reads the pool, turning them off drops every word', t => replay(t, 'prose-toggle', { ...recent(), 'data/settings.json': '{"lanternText": "off"}' }));
test('a transcript ending on an unanswered task notification seeds as waiting, not working', t => replay(t, 'seed-task-notification', {
  ...transcript(UUID(1), [user('Fix it'), answer('Fixed. **You:** try it'), turnEnd, user('<task-notification><summary>Agent finished</summary></task-notification>')]),
  ...transcript(UUID(2), [user('Start on the docs')]), // mid-turn, for contrast
}));

// Only the lines that mark a turn decide a seeded session's state. Whatever else Claude Code writes after the turn (each
// tail below is shaped like lines in real transcripts) leaves a finished turn waiting and an unfinished one working.
const meta = text => ({ type: 'user', isMeta: true, cwd: '/work', message: { role: 'user', content: text } });
const local = content => ({ type: 'system', subtype: 'local_command', cwd: '/work', content });
const AFTER_TURN = {
  'a /rename': [{ type: 'custom-title', customTitle: 'mediator' }, { type: 'agent-name', agentName: 'mediator' },
    local('<command-name>/rename</command-name>'), local('<local-command-stdout>Session renamed to: mediator</local-command-stdout>'),
    meta('<system-reminder>\nThe user named this session "mediator".\n</system-reminder>')],
  'an older local command': [user('<command-name>/clear</command-name> <command-message>clear</command-message>'), user('<local-command-stdout></local-command-stdout>')],
  'a local command caveat': [meta([{ type: 'text', text: '<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>' }])],
  'a ! shell line': [user('<bash-input>git status</bash-input>'), user('<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>')],
  'an attachment': [{ type: 'attachment', attachment: { type: 'hook_success' } }, { type: 'attachment', attachment: { type: 'queued_command' } }],
  'system notes': [{ type: 'system', subtype: 'stop_hook_summary' }, { type: 'system', subtype: 'away_summary', content: 'You were fixing it.' },
    { type: 'system', subtype: 'informational' }, { type: 'system', subtype: 'api_error' }],
  'bookkeeping': ['file-history-snapshot', 'ai-title', 'pr-link', 'cost-state', 'last-prompt', 'permission-mode', 'mode', 'queue-operation'].map(type => ({ type })), // (one ending on cost-state has closed: see the closed-tab test)
  'a kind Claude Code adds later': [{ type: 'something-new', message: { content: 'hello' } }],
};
test('a transcript ending on lines that aren\'t a turn seeds from the last turn: waiting after a finished one, working mid-turn', async t => {
  const kinds = Object.entries(AFTER_TURN), file = (i, done) => `.claude/projects/-work/0000${String(i).padStart(4, '0')}-${done ? 1 : 2}000-4000-8000-000000000000.jsonl`;
  const finished = [user('Fix it'), answer('Fixed.'), turnEnd];
  const midTurn = [user('Fix it'), { type: 'assistant', cwd: '/work', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }];
  const base = await serve(t, Object.assign({}, ...kinds.flatMap(([, tail], i) => [
    { [file(i, true)]: jsonl([...finished, ...tail]) }, { [file(i, false)]: jsonl([...midTurn, ...tail]) }])));
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.length === kinds.length * 2 && s; }, 'every transcript to be seeded');
  const state = (i, done) => sessions.find(s => s.id === path.basename(file(i, done), '.jsonl')).state;
  assert.deepStrictEqual(Object.fromEntries(kinds.map(([kind], i) => [kind, [state(i, true), state(i, false)]])),
    Object.fromEntries(kinds.map(([kind]) => [kind, ['waiting', 'working']])));
});

// The Claude app's transcripts never get a turn_duration marker, so only their own lines say how a turn ended. Real tails
// from Dace's desktop sessions (test/fixtures/desktop-turns.jsonl, text redacted): a finished turn ends on end_turn and
// stop_hook_summary; an Esc interrupt ends on a list-shaped "[Request interrupted by
// user]" line with no Stop after it, so it's back at the prompt with nothing asked (idle); a side-session event is a
// string-shaped <system-reminder> with no origin, which isn't a prompt; and a typed prompt (origin.kind human) is a turn
// starting, even one whose text starts with a <system-reminder> (306 of them in one of Dace's transcripts; the last case is
// a finished turn, then the typed prompt reshaped that way). Seeded with no process, the transcript is all there is.
test('desktop transcripts seed from their own turn ends: finished waits, an interrupt idles, a side-session event isn\'t a prompt', async t => {
  const cases = {}; let name;
  for (const line of fs.readFileSync(path.join(__dirname, 'fixtures/desktop-turns.jsonl'), 'utf8').trim().split('\n')) {
    const j = JSON.parse(line);
    if (j.__case) cases[name = j.__case] = []; else cases[name].push(line);
  }
  const names = Object.keys(cases), file = i => `.claude/projects/-Users-user/${UUID(i)}.jsonl`;
  const base = await serve(t, Object.fromEntries(names.map((n, i) => [file(i), cases[n].join('\n') + '\n'])));
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.length === names.length && s; }, 'every transcript to be seeded');
  assert.deepStrictEqual(Object.fromEntries(names.map((n, i) => [n, sessions.find(s => s.id === UUID(i)).state])),
    { finished: 'waiting', interrupted: 'idle', 'interrupted-tool-use': 'idle', 'finished-then-side-session': 'waiting', 'typed-prompt': 'working',
      'typed-prompt-starting-with-a-reminder': 'working' }); // origin.kind human says it's a prompt, whatever its text starts with
});

// The transcript only stands in when no hook has said: a session the hooks already know keeps its state when adoption
// finds its process and reads a transcript that says otherwise (here one that hasn't caught up with the Stop yet).
test('adoption never overrides the state a hook gave a session with what its transcript says', async t => {
  const proc = spawn('sleep', ['60']), other = spawn('sleep', ['60']), id = UUID(8), unknown = UUID(9);
  t.after(() => { proc.kill(); other.kill(); });
  const transcriptOf = s => `.claude/projects/-work/${s}.jsonl`;
  let home;
  const base = await serve(t, {
    [transcriptOf(id)]: jsonl([user('Fix it'), ...AFTER_TURN['a /rename']]), // reads as mid-turn
    [transcriptOf(unknown)]: jsonl([user('Fix it'), answer('Fixed.'), turnEnd]),
    'no-bin/ps': `#!/bin/sh\n[ -f "$HOME/go" ] && echo "${proc.pid} claude" && echo "${other.pid} claude"\n`,
    [`.claude/sessions/${proc.pid}.json`]: JSON.stringify({ pid: proc.pid, sessionId: id, cwd: '/work' }),
    [`.claude/sessions/${other.pid}.json`]: JSON.stringify({ pid: other.pid, sessionId: unknown, cwd: '/work' }),
  }, h => {
    home = h;
    fs.chmodSync(path.join(h, 'no-bin/ps'), 0o755);
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000); // too old for startup seeding: only adoption finds them
    for (const s of [id, unknown]) fs.utimesSync(path.join(h, transcriptOf(s)), dayAgo, dayAgo);
  }, { LANTERN_ADOPT_SECONDS: '0.2' });
  await post(base, '/event', { session_id: id, hook_event_name: 'Stop', cwd: '/work', last_assistant_message: 'Fixed.' });
  fs.writeFileSync(path.join(home, 'go'), '');
  // the pass that adopts the unknown session also read the hooked one's transcript, since the hook gave it no process
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.some(x => x.id === unknown) && s; }, 'adoption to run');
  assert.deepStrictEqual(sessions.map(s => [s.id, s.state]), [[id, 'waiting'], [unknown, 'waiting']]);
});

// The Claude app's session files say which session started which; a side session whose parent is alive gets `parent`.
const appSession = (local, cli, from) => ({ [`Library/Application Support/Claude/claude-code-sessions/a/b/${local}.json`]: JSON.stringify({ sessionId: local, cliSessionId: cli, ...(from ? { spawnedFrom: { sessionId: from } } : {}) }) });
test('a side session with a live parent points at it', t => replay(t, 'seed-side-session', {
  ...transcript(UUID(3), [user('Plan the release'), answer('Started a side session.'), turnEnd]),
  ...transcript(UUID(4), [user('Write the changelog'), answer('Done. **You:** nothing'), turnEnd]),
  ...appSession('local_parent', UUID(3)),
  ...appSession('local_child', UUID(4), 'local_parent'),
}));

test('a side session whose parent ended stops pointing at it', async t => {
  const base = await serve(t, {
    ...transcript(UUID(3), [user('Plan the release'), answer('Started a side session.'), turnEnd]),
    ...transcript(UUID(4), [user('Write the changelog'), answer('Done.'), turnEnd]),
    ...appSession('local_parent', UUID(3)), ...appSession('local_child', UUID(4), 'local_parent'),
  }, () => {}, { LANTERN_SWEEP_SECONDS: '0.1' });
  const child = async () => (await snapshot(base)).sessions.find(s => s.id === UUID(4));
  await until(async () => (await child())?.parent === UUID(3), 'the side session to point at its parent');
  await post(base, '/event', { session_id: UUID(3), hook_event_name: 'SessionEnd', cwd: '/work' });
  const s = await until(async () => { const x = await child(); return !x.parent && x; }, 'the link to go with the parent');
  assert.strictEqual(s.state, 'waiting');
});

// With no process known (hooks that carry no pid, or seeded from a transcript alone), only time ends a session: quiet past
// LANTERN_EXPIRE_SECONDS it goes, unless the hooks left it waiting on me, which gets LANTERN_WAITING_EXPIRE_SECONDS. A
// seeded one hasn't proved it's alive, so it gets the short limit even while waiting.
test('a session with no known process goes once quiet past the expiry, or the longer one while a hook left it waiting', async t => {
  const seeded = UUID(1), env = waiting => ({ LANTERN_EXPIRE_SECONDS: '3', LANTERN_WAITING_EXPIRE_SECONDS: String(waiting), LANTERN_SWEEP_SECONDS: '0.1' });
  const ids = async base => (await snapshot(base)).sessions.map(s => s.id).sort();
  const stop = { session_id: 'waiting', hook_event_name: 'Stop', cwd: '/w', last_assistant_message: 'Done.' };
  const base = await serve(t, transcript(seeded, [user('Fix it'), answer('Fixed.'), turnEnd]), () => {}, env(600));
  await until(async () => (await ids(base)).includes(seeded), 'the transcript to be seeded');
  await post(base, '/event', { session_id: 'working', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await post(base, '/event', { session_id: 'idle', hook_event_name: 'SessionStart', cwd: '/w', source: 'startup' });
  await post(base, '/event', stop);
  assert.strictEqual((await snapshot(base)).sessions.find(s => s.id === 'waiting').state, 'waiting');
  await until(async () => (await ids(base)).join() === 'waiting', 'all but the hooked waiting session to go');
  await wait(1500); // well past the short expiry: still there
  assert.deepStrictEqual(await ids(base), ['waiting']);
  // and past the waiting expiry it goes too
  const short = await serve(t, {}, () => {}, env(1));
  await post(short, '/event', stop);
  await until(async () => (await ids(short)).length === 0, 'the waiting session to go past the waiting expiry');
});

// A terminal `claude` that's been quiet for a day is still there after a restart, and stays: it's seeded with its process
// (from Claude Code's sessions/<pid>.json), so the sweep keeps it until that process ends instead of timing it out.
// A sleeping child stands in for the process, and a fake `ps` on the server's PATH reports it as `claude`.
test('a long-quiet session whose claude process is alive is seeded with that process', async t => {
  const proc = spawn('sleep', ['60']), id = UUID(5), file = `.claude/projects/-work/${id}.jsonl`;
  t.after(() => proc.kill());
  const base = await serve(t, {
    [file]: jsonl([user('Fix it'), answer('Fixed. **You:** try it'), turnEnd]),
    [`.claude/sessions/${proc.pid}.json`]: JSON.stringify({ pid: proc.pid, sessionId: id, cwd: '/work' }),
    'no-bin/ps': `#!/bin/sh\necho "  ${proc.pid} claude"\n`,
  }, home => {
    fs.chmodSync(path.join(home, 'no-bin/ps'), 0o755);
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    fs.utimesSync(path.join(home, file), dayAgo, dayAgo);
  });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id), 'the live session to be seeded');
  assert.deepStrictEqual({ pids: s.pids, state: s.state }, { pids: [proc.pid], state: 'waiting' });
});

// Only a running claude process makes a live moth. A new claude whose transcript isn't written yet has no usable
// sessions/<pid>.json, and its folder's newest transcript (a long-finished session) must not stand in for it.
test('a claude with no session record yet does not bring back the finished session in its folder', async t => {
  const proc = spawn('sleep', ['60']), old = UUID(1), real = UUID(2), other = spawn('sleep', ['60']);
  t.after(() => { proc.kill(); other.kill(); });
  const base = await serve(t, {
    [`.claude/projects/-work/${old}.jsonl`]: jsonl([user('Fix it'), answer('Fixed. **You:** try it'), turnEnd]),
    [`.claude/projects/-elsewhere/${real}.jsonl`]: jsonl([user('Other'), answer('Done.'), turnEnd]),
    [`.claude/sessions/${other.pid}.json`]: JSON.stringify({ pid: other.pid, sessionId: real, cwd: '/elsewhere' }),
    'no-bin/ps': `#!/bin/sh\necho "${proc.pid} claude"\necho "${other.pid} claude"\n`,
    'no-bin/lsof': '#!/bin/sh\necho "p1"\necho "n/work"\n',
  }, home => {
    for (const bin of ['ps', 'lsof']) fs.chmodSync(path.join(home, 'no-bin', bin), 0o755);
    const old10 = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    fs.utimesSync(path.join(home, `.claude/projects/-work/${old}.jsonl`), old10, old10);
  });
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.some(x => x.id === real) && s; }, 'the running session to be seeded');
  assert.deepStrictEqual(sessions.map(x => x.id), [real]);
});

// sessions/<pid>.json names when its process started (procStart). A pid reused by another claude after the first ended
// leaves the old record behind, and it must not count for the new process.
test('a sessions record whose process start differs from the running pid\'s is stale and ignored', async t => {
  const stale = spawn('sleep', ['60']), fresh = spawn('sleep', ['60']), a = UUID(1), b = UUID(2);
  t.after(() => { stale.kill(); fresh.kill(); });
  const started = 'Thu Oct 22 22:43:53 2026';
  const base = await serve(t, {
    [`.claude/projects/-work/${a}.jsonl`]: jsonl([user('Old'), answer('Done.'), turnEnd]),
    [`.claude/projects/-work/${b}.jsonl`]: jsonl([user('New'), answer('Done.'), turnEnd]),
    [`.claude/sessions/${stale.pid}.json`]: JSON.stringify({ pid: stale.pid, sessionId: a, cwd: '/work', procStart: 'Mon Oct 12 09:00:00 2026' }),
    [`.claude/sessions/${fresh.pid}.json`]: JSON.stringify({ pid: fresh.pid, sessionId: b, cwd: '/work', procStart: started }),
    'no-bin/ps': `#!/bin/sh\ncase "$*" in *lstart*) echo "${started}";; *) echo "${stale.pid} claude"; echo "${fresh.pid} claude";; esac\n`,
  }, home => {
    fs.chmodSync(path.join(home, 'no-bin/ps'), 0o755);
    const old10 = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    for (const id of [a, b]) fs.utimesSync(path.join(home, `.claude/projects/-work/${id}.jsonl`), old10, old10);
  });
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.some(x => x.id === b) && s; }, 'the verified session to be seeded');
  assert.deepStrictEqual(sessions.map(x => x.id), [b]);
});

// Dace's closed tabs (Nov 2): he closed three Claude Code tabs a minute before Lantern relaunched. Each process wrote its
// exit lines (last-prompt, then cost-state) as it went, which made the transcript recent, so the recent-transcript pass
// seeded all three with no process and they hung about as waiting moths until the 20 minute timeout.
// test/fixtures/closed-tab has the shape of the tail they all ended on (made-up ids, times and text). A transcript that ends on cost-state is
// closed: it isn't seeded, and one with no process that closes while the lantern runs goes on the next sweep. One that
// was resumed (its process writes after the cost-state) and one still running stay, though no process is tied to them
// (no ps here, so none is).
const CLOSED = UUID(9), CLOSED_TAIL = fs.readFileSync(path.join(__dirname, 'fixtures/closed-tab', `${CLOSED}.jsonl`), 'utf8');
const EXIT_LINES = CLOSED_TAIL.split('\n').filter(Boolean).slice(-2).join('\n') + '\n'; // last-prompt, then cost-state
test('a restart doesn\'t seed a session that closed just before it, and does seed one resumed since', async t => {
  const resumed = UUID(1), running = UUID(2);
  const base = await serve(t, {
    [`.claude/projects/-work/${CLOSED}.jsonl`]: CLOSED_TAIL,
    [`.claude/projects/-work/${resumed}.jsonl`]: jsonl([user('Fix it'), answer('Fixed.'), turnEnd]) + EXIT_LINES + jsonl([{ type: 'last-prompt' }, { type: 'file-history-snapshot' }]),
    [`.claude/projects/-work/${running}.jsonl`]: jsonl([user('Fix it'), answer('Fixed.'), turnEnd]),
  }); // the default sweep (30 s) doesn't run in this test, so only seeding decides
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.length > 0 && s; }, 'the recent transcripts to be seeded'); // all at once
  assert.deepStrictEqual(sessions.map(s => s.id).sort(), [resumed, running]);
});

// A session whose process is known is left to reap(): a `claude --resume` that hasn't written yet, or a second process of
// one session, still runs behind a transcript ending on cost-state.
test('a session with no process known goes on the next sweep once its transcript says it closed; one still running, or with a live process, stays', async t => {
  const running = UUID(2), closing = UUID(3), resuming = UUID(4);
  let home;
  const base = await serve(t, {
    [`.claude/projects/-work/${running}.jsonl`]: jsonl([user('Fix it'), answer('Fixed.'), turnEnd]),
    [`.claude/projects/-work/${closing}.jsonl`]: jsonl([user('Fix it'), answer('Fixed.'), turnEnd]),
    [`.claude/projects/-work/${resuming}.jsonl`]: jsonl([user('Fix it'), answer('Fixed.'), turnEnd]) + EXIT_LINES,
  }, h => home = h, { LANTERN_SWEEP_SECONDS: '0.1' });
  const ids = async () => (await snapshot(base)).sessions.map(s => s.id).sort();
  await until(async () => (await ids()).length === 2, 'the two open ones to be seeded');
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(process.pid) }, // a live pid: this test's own
    body: JSON.stringify({ session_id: resuming, hook_event_name: 'SessionStart', source: 'resume', cwd: '/work', transcript_path: path.join(home, `.claude/projects/-work/${resuming}.jsonl`) }) });
  await until(async () => (await ids()).includes(resuming), 'the resumed session to land');
  fs.appendFileSync(path.join(home, `.claude/projects/-work/${closing}.jsonl`), EXIT_LINES); // its tab closes
  await until(async () => !(await ids()).includes(closing), 'the closed session to go');
  await wait(300); // a few more sweeps
  assert.deepStrictEqual(await ids(), [running, resuming]);
});

// One tab holds one session: a session starting in a tab replaces the one that was there, when that one has no process left.
const sameTab = (header, tab) => async t => {
  const base = await serve(t);
  const hook = (id, at) => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', [header]: at },
    body: JSON.stringify({ session_id: id, hook_event_name: 'Stop', cwd: '/work', last_assistant_message: 'Done.' }) });
  await hook(UUID(1), tab(1));
  await hook(UUID(2), tab(2));
  await until(async () => (await snapshot(base)).sessions.length === 2, 'both sessions to land');
  await hook(UUID(3), tab(1));
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.some(x => x.id === UUID(3)) && s; }, 'the new session to land');
  assert.deepStrictEqual(sessions.map(x => x.id).sort(), [UUID(2), UUID(3)]);
};
test('a new session in the same iTerm tab replaces the old one, and other tabs are left alone', sameTab('x-iterm-session', n => `w0t0p0:0000000${n}-0000-4000-8000-00000000000a`));
test('a new session in the same Rex pane replaces the old one, and other panes are left alone', sameTab('x-rex-block', n => `block:0000000${n}-0000-7000-8000-00000000000a`));

test('a new session in a tab leaves the session there alone while its process still runs', async t => {
  const base = await serve(t), tab = 'w0t0p0:00000001-0000-4000-8000-00000000000a';
  const hook = (id, pid) => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-iterm-session': tab, ...(pid ? { 'x-claude-pid': String(pid) } : {}) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'Stop', cwd: '/work', last_assistant_message: 'Done.' }) });
  await hook(UUID(1), process.pid); // a live pid: this test's own process
  await hook(UUID(3)); // a `claude` started from inside it shares the tab id
  await until(async () => (await snapshot(base)).sessions.some(x => x.id === UUID(3)), 'the new session to land');
  await hook(UUID(1), process.pid); // and the first one speaking again (not joining) doesn't remove the second
  await wait(100);
  assert.deepStrictEqual((await snapshot(base)).sessions.map(x => x.id).sort(), [UUID(1), UUID(3)]);
});

// Claude Code's sessions/<pid>.json says whether a running session is busy or idle, and that wins over the transcript;
// without a status there (older versions, or one it doesn't know), the transcript's last turn decides.
// One session in two processes, one idle and one with a status Claude Code added later: the unknown one says nothing, so
// Claude Code says idle, the way bySession merges the same mix. A compaction's check then lands it.
test('check() reads an idle process beside one with an unrecognised status as idle', async t => {
  const id = UUID(5), file = `.claude/projects/-work/${id}.jsonl`, other = process.ppid;
  const status = (pid, st) => ({ [`.claude/sessions/${pid}.json`]: JSON.stringify({ pid, sessionId: id, cwd: '/work', status: st }) });
  let home;
  const base = await serve(t, { [file]: jsonl([user('Fix it')]), ...status(process.pid, 'idle'), ...status(other, 'something-new') }, h => home = h);
  const hook = (pid, ev) => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(pid) },
    body: JSON.stringify({ session_id: id, cwd: '/work', transcript_path: path.join(home, file), ...ev }) });
  await hook(process.pid, { hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  await hook(other, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} });
  await hook(process.pid, { hook_event_name: 'SessionStart', source: 'compact' });
  const s = (await snapshot(base)).sessions.find(x => x.id === id);
  assert.deepStrictEqual({ pids: s.pids.slice().sort(), state: s.state }, { pids: [process.pid, other].sort(), state: 'idle' });
});

test('a live session seeds from Claude Code\'s own status when it gives one, and from its transcript when not', async t => {
  const midTurn = [user('Fix it')], finished = [user('Fix it'), answer('Fixed.'), turnEnd];
  // idle mid-turn: no finished turn to wait on, so it's at the prompt (as check() reads Claude Code's idle)
  // with a fresh unfinished agent transcript (the last true): Claude Code idle means nothing is pending, so it doesn't wait on it
  const cases = [['idle', midTurn, 'idle'], ['idle', finished, 'waiting'], ['busy', finished, 'working'], [undefined, midTurn, 'working'], ['something-new', midTurn, 'working'],
    ['idle', finished, 'waiting', true], [undefined, finished, 'paused', true]];
  const procs = cases.map(() => spawn('sleep', ['60']));
  t.after(() => procs.forEach(p => p.kill()));
  const file = i => `.claude/projects/-work/${UUID(i)}.jsonl`;
  const base = await serve(t, Object.assign({ 'no-bin/ps': `#!/bin/sh\n${procs.map(p => `echo "${p.pid} claude"`).join('\n')}\n` },
    ...cases.map(([status, lines, , agent], i) => ({
      [file(i)]: jsonl(lines),
      ...agent ? { [`.claude/projects/-work/${UUID(i)}/subagents/agent-a1.jsonl`]: jsonl([user('Audit it')]) } : {},
      [`.claude/sessions/${procs[i].pid}.json`]: JSON.stringify({ pid: procs[i].pid, sessionId: UUID(i), cwd: '/work', ...(status ? { status } : {}) }),
    }))), home => {
    fs.chmodSync(path.join(home, 'no-bin/ps'), 0o755);
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000); // too old for the recent-transcript pass: only the live one finds them
    cases.forEach((_, i) => fs.utimesSync(path.join(home, file(i)), dayAgo, dayAgo));
  });
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.length === cases.length && s; }, 'the live sessions to be seeded');
  assert.deepStrictEqual(cases.map((_, i) => sessions.find(s => s.id === UUID(i)).state), cases.map(c => c[2]));
});

// The Claude app's Code tab runs `claude` from inside its own folder, so ps names it by a full path with spaces in it.
// It's as live as a terminal one: a preview, which gets no hooks, has only seeding and adoption to find it by.
test('a quiet Claude app session is seeded with its process, though ps names it by a path with spaces', async t => {
  const proc = spawn('sleep', ['60']), id = UUID(7), file = `.claude/projects/-work/${id}.jsonl`;
  t.after(() => proc.kill());
  const base = await serve(t, {
    [file]: jsonl([user('Fix it'), answer('Fixed. **You:** try it'), turnEnd]),
    [`.claude/sessions/${proc.pid}.json`]: JSON.stringify({ pid: proc.pid, sessionId: id, cwd: '/work', entrypoint: 'claude-desktop' }),
    'no-bin/ps': `#!/bin/sh\necho "${proc.pid} /Users/me/Library/Application Support/Claude/claude-code/2.1.299/x/claude.app/Contents/MacOS/claude"\n`,
  }, home => {
    fs.chmodSync(path.join(home, 'no-bin/ps'), 0o755);
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    fs.utimesSync(path.join(home, file), dayAgo, dayAgo);
  });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id), 'the Claude app session to be seeded');
  assert.deepStrictEqual({ pids: s.pids, state: s.state }, { pids: [proc.pid], state: 'waiting' });
});

// A `claude` the hooks never told the lantern about (iTerm restarted, a hook failed) shows up after startup: the next
// adoption pass finds it through ps and its sessions/<pid>.json and seeds it with its process, as startup would have.
test('a running session the lantern missed is adopted with its process on the next pass', async t => {
  const id = UUID(6), file = `.claude/projects/-work/${id}.jsonl`;
  let home;
  const base = await serve(t, { 'no-bin/ps': '#!/bin/sh\n[ -f "$HOME/pids" ] && read -r line < "$HOME/pids" && echo "$line"\n' }, h => {
    home = h;
    fs.chmodSync(path.join(h, 'no-bin/ps'), 0o755);
  }, { LANTERN_ADOPT_SECONDS: '0.2' });
  await wait(300); // at least one pass that found nothing (a floor, not a deadline: the adoption below is awaited by condition)
  assert.deepStrictEqual((await snapshot(base)).sessions, []);
  const proc = spawn('sleep', ['60']);
  t.after(() => proc.kill());
  fs.mkdirSync(path.join(home, '.claude/projects/-work'), { recursive: true });
  fs.writeFileSync(path.join(home, file), jsonl([user('Fix it'), answer('Fixed. **You:** try it'), turnEnd]));
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
  fs.utimesSync(path.join(home, file), dayAgo, dayAgo);
  fs.mkdirSync(path.join(home, '.claude/sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, `.claude/sessions/${proc.pid}.json`), JSON.stringify({ pid: proc.pid, sessionId: id, cwd: '/work' }));
  fs.writeFileSync(path.join(home, 'pids'), `  ${proc.pid} claude\n`);
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id), 'the running session to be adopted');
  assert.deepStrictEqual({ pids: s.pids, state: s.state }, { pids: [proc.pid], state: 'waiting' });
});

// One session, two processes: Dace's c0223694 ran in the Claude app (pid 58104, status idle) and in a terminal `claude
// --resume` (pid 84025, busy) at once. test/fixtures/two-procs.json holds those two real status files; sleeping children
// stand in for the processes, and a fake ps lists whichever pids are in $HOME/pids. Lantern kept one pid per session:
// seeding took the first in ps order (the app's, idle, so it showed waiting while the terminal worked), adoption re-read
// the 85 MB transcript every minute for the other pid only to throw it away, and quitting the app dropped a session
// still running in iTerm.
const TWO_PROCS = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/two-procs.json'), 'utf8'));
async function twoProcs(t, listed = true, adopt = 0.2) {
  const [app, term] = TWO_PROCS.map(() => spawn('sleep', ['60']));
  t.after(() => { app.kill(); term.kill(); });
  const id = TWO_PROCS[0].sessionId, file = `.claude/projects/-Users-user/${id}.jsonl`;
  const ps = procs => procs.map(p => `${p.pid} ${p === app ? '/Applications/Claude.app/Contents/MacOS/claude' : 'claude'}\n`).join('');
  let home;
  const base = await serve(t, {
    [file]: jsonl([user('Fix it'), answer('Fixed. **You:** try it')]), // the transcript alone would say waiting
    ...Object.fromEntries([app, term].map((p, i) => [`.claude/sessions/${p.pid}.json`, JSON.stringify({ ...TWO_PROCS[i], pid: p.pid, procStart: 'Thu Oct 22 22:43:53 2026' })])), // the fake ps below says every process started then
    'no-bin/ps': '#!/bin/sh\ncase "$*" in *lstart*) echo "Thu Oct 22 22:43:53 2026"; exit;; esac\n[ -f "$HOME/pids" ] && while read -r line; do echo "$line"; done < "$HOME/pids"\n', // builtins only: PATH is empty
    pids: listed ? ps([app, term]) : '',
  }, h => {
    home = h;
    fs.chmodSync(path.join(h, 'no-bin/ps'), 0o755);
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000); // too old for the recent-transcript pass: only its processes find it
    fs.utimesSync(path.join(h, file), dayAgo, dayAgo);
  }, { LANTERN_SWEEP_SECONDS: '0.1', LANTERN_ADOPT_SECONDS: String(adopt) });
  const session = async () => (await snapshot(base)).sessions.find(s => s.id === id);
  const list = procs => fs.writeFileSync(path.join(home, 'pids'), ps(procs));
  // a process ending: gone from ps, then reaped (so kill(pid, 0) fails)
  const end = async (proc, left) => { list(left); const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; };
  return { base, home, id, file, app, term, session, list, end };
}

test('a session running in the Claude app and a terminal at once seeds busy, with both processes, and stays until both end', async t => {
  const { app, term, session, end } = await twoProcs(t, true, 600); // no adoption pass to bring a dropped session back
  const s = await until(session, 'the session to be seeded');
  assert.deepStrictEqual({ state: s.state, pids: s.pids }, { state: 'working', pids: [app.pid, term.pid] });
  await end(app, [term]); // quitting the app: the terminal still runs it
  await until(async () => (await session())?.pids?.join() === String(term.pid), 'the app\'s process to drop out');
  assert.strictEqual((await session()).state, 'working');
  await end(term, []);
  await until(async () => !(await session()), 'the session to end with its last process');
});

test('adoption adds a known session\'s other process to it instead of re-reading its transcript', async t => {
  const { base, home, id, file, app, term, session, list, end } = await twoProcs(t, false); // ps lists nothing at first
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(term.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/Users/user', transcript_path: path.join(home, file), prompt: 'go' }) });
  list([app, term]);
  await until(async () => (await session()).pids.join() === `${app.pid},${term.pid}`, 'adoption to add the app\'s process');
  // a compaction's check reads every process: the app's says idle, but the terminal's busy one is still working
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(term.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'SessionStart', source: 'compact', cwd: '/Users/user', transcript_path: path.join(home, file) }) });
  assert.strictEqual((await session()).state, 'working');
  await end(term, [app]); // the terminal that sent the hooks closes; the app still runs it
  await wait(500); // five sweeps
  assert.deepStrictEqual((await session())?.pids, [app.pid]);
});

// A stats log (stats.sqlite) at the schema of version 2, holding the given spans ([kind, session, began, ended, data]),
// then any `more` SQL (events, say).
function statsLog(spans, more = '') {
  const db = path.join(tmp, `stats-${process.pid}-${Math.random()}.sqlite`);
  const rows = spans.map(([kind, session, began, ended, data = {}]) => `('${kind}', ${session ? `'${session}'` : 'NULL'}, ${began}, ${ended}, '${JSON.stringify(data)}')`);
  execFileSync('sqlite3', [db], { input: `
    CREATE TABLE spans (kind TEXT NOT NULL, session TEXT, began INTEGER NOT NULL, ended INTEGER, data TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE events (time INTEGER NOT NULL, kind TEXT NOT NULL, session TEXT, data TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE gauges (time INTEGER NOT NULL, alive INTEGER, working INTEGER, waiting INTEGER, snoozed INTEGER, fireflies INTEGER, agents INTEGER, strays INTEGER, graveyard INTEGER);
    CREATE TABLE achievements (id TEXT NOT NULL, day TEXT NOT NULL, time INTEGER NOT NULL, data TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (id, day));
    PRAGMA user_version = 2;
    INSERT INTO spans (kind, session, began, ended, data) VALUES ${rows.join(', ')};${more}` });
  return fs.readFileSync(db);
}
// The start of the day before the current one, for days starting at `hour`.
function yesterdayFrom(hour) {
  const day = new Date(); day.setHours(hour, 0, 0, 0);
  if (day > new Date()) day.setDate(day.getDate() - 1); // today's day hasn't started yet: it's still yesterday's
  day.setDate(day.getDate() - 1);
  return day;
}

// The stats panel's numbers, from GET /stats over a small log: yesterday, ten hours of lantern with two of them violet,
// eight hours of sessions with two hours of waits (three answered: 10, 30 and 50 minutes; one that ended unanswered).
test('stats: warm moths, warm lantern and response times', async t => {
  const day = yesterdayFrom(0); // days start at midnight unless settings say otherwise
  const at = (h, m = 0) => new Date(day).setHours(h, m);
  const min = 60 * 1000, answered = { how: 'answered' };
  const base = await serve(t, { 'data/stats.sqlite': statsLog([
    ['server', null, at(10), at(20)],
    ['violet', null, at(12), at(13)], ['violet', null, at(15), at(16)],
    ['alive', 'a', at(10), at(14), { title: 'Fix it', project: 'lantern' }], ['alive', 'b', at(14), at(18)],
    ['waiting', 'a', at(11), at(11) + 10 * min, answered],
    ['waiting', 'a', at(12), at(12) + 30 * min, answered],
    ['waiting', 'b', at(15), at(15) + 50 * min, answered],
    ['waiting', 'b', at(17, 30), at(18), { how: 'ended' }],
  ], `INSERT INTO events (time, kind, session, data) VALUES (${at(13)}, 'pr', 'a', '{"url":"https://github.com/o/r/pull/7","change":"merged","from":"ready"}');`) });
  const stats = await (await fetch(base + '/stats')).json();
  const y = stats.days.at(-2); // yesterday: days run oldest first and end with today
  assert.deepStrictEqual(
    { warmMoths: y.warmMoths, warmLantern: y.warmLantern, medianWait: y.medianWait, slowWait: y.slowWait, waits: y.waits, answered: y.answered },
    { warmMoths: 75, warmLantern: 80, medianWait: 30 * min, slowWait: 50 * min, waits: 4, answered: 3 });
  // the recap's session cards: each session's title and project, and what its PRs did
  assert.deepStrictEqual(stats.spans.find(s => s[0] === 'alive' && s[4] === 'a').slice(4), ['a', 'Fix it', 'lantern']);
  assert.deepStrictEqual(stats.prs, [[at(13), 'a', 'https://github.com/o/r/pull/7', 'merged', null, null]]);
});

// A day runs from one day rollover (settings.dayStart) to the next, so an hour of work just before it lands on the day before.
test('stats: days start at the day rollover', async t => {
  const start = +yesterdayFrom(6), hour = 3600000;
  const base = await serve(t, { 'data/settings.json': '{"dayStart": "06:00"}', 'data/stats.sqlite': statsLog([
    ['alive', 'late', start - 2 * hour, start - hour], // 4am to 5am: still the day before's
    ['alive', 'early', start + hour, start + 2 * hour], // 7am to 8am
  ]) });
  const { days } = await (await fetch(base + '/stats')).json();
  assert.deepStrictEqual(days.slice(-3, -1).map(d => [d.start, d.mothMs]), [[start - 24 * hour, hour], [start, hour]]);
});

// Quiet from turns quiet hours on by itself, until quietEnd, as if the moon were pressed; turned off by hand that night,
// they stay off.
const hhmm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
test('quiet from turns quiet hours on, and leaves them off once ended by hand', async t => {
  const base = await serve(t);
  const hour = 3600000, from = new Date(Date.now() - hour), end = new Date(Date.now() + hour);
  const until = new Date(end); until.setSeconds(0, 0);
  await post(base, '/settings', { quietFrom: hhmm(from), quietEnd: hhmm(end) });
  assert.strictEqual((await snapshot(base)).settings.quietUntil, +until);
  await post(base, '/settings', { quietUntil: 0 }); // the moon, pressed to end it
  await post(base, '/settings', { quietFrom: hhmm(from) });
  assert.ok((await snapshot(base)).settings.quietUntil <= Date.now(), 'quiet hours came back on after being turned off');
});

// With quiet until switched off, quiet hours have no end: quiet from turns them on even with quietEnd behind it, and
// they last until the moon is pressed. Ended by hand, they stay off that night.
test('with quiet until off, quiet hours last until the moon is pressed', async t => {
  const base = await serve(t, { 'data/settings.json': '{"quietEndOn": false}' });
  const hour = 3600000;
  await post(base, '/settings', { quietFrom: hhmm(new Date(Date.now() - 2 * hour)), quietEnd: hhmm(new Date(Date.now() - hour)) });
  assert.strictEqual((await snapshot(base)).settings.quietUntil, 8.64e15);
  await post(base, '/settings', { quietUntil: 0 });
  await post(base, '/settings', { quietFrom: hhmm(new Date(Date.now() - 2 * hour)) });
  assert.ok((await snapshot(base)).settings.quietUntil <= Date.now(), 'quiet hours came back on after being turned off');
});

// A snooze logs a 'snoozed' span for the part of the wait it covered: from the snooze to the end of the wait. The server
// writes it a moment after each request (its next look at the sessions), so each bound runs from just before the request
// to when the test first saw the row.
test('stats: a snooze is logged as a snoozed span, from the snooze to the end of the wait', async t => {
  let home;
  const base = await serve(t, {}, h => home = h);
  const spans = () => JSON.parse(execFileSync('sqlite3', ['-json', path.join(home, 'data/stats.sqlite'),
    "SELECT kind, began, ended FROM spans WHERE session = 's1' AND kind IN ('waiting', 'snoozed') ORDER BY rowid"], { encoding: 'utf8' }) || '[]');
  const turn = name => post(base, '/event', { session_id: 's1', hook_event_name: name, cwd: '/work/s1', last_assistant_message: 'Done.' });
  await turn('UserPromptSubmit');
  await turn('Stop');
  await until(() => spans().some(s => s.kind === 'waiting'), 'the wait to be logged');
  const snoozedFrom = Date.now();
  await post(base, '/snooze', { id: 's1', snoozed: true });
  const snooze = await until(() => spans().find(s => s.kind === 'snoozed'), 'a snoozed span');
  const snoozedBy = Date.now();
  const wokeFrom = Date.now();
  await turn('UserPromptSubmit');
  const done = await until(() => { const all = spans(); return all.every(s => s.ended) && all; }, 'the wait and the snooze to end');
  const wokeBy = Date.now();
  const waiting = done.find(s => s.kind === 'waiting'), snoozed = done.filter(s => s.kind === 'snoozed');
  assert.strictEqual(snoozed.length, 1);
  assert.ok(snooze.began >= snoozedFrom && snooze.began <= snoozedBy, `the snooze began at ${snooze.began}, not between ${snoozedFrom} and ${snoozedBy}`);
  assert.ok(snoozed[0].ended >= wokeFrom && snoozed[0].ended <= wokeBy, `the snooze ended at ${snoozed[0].ended}, not between ${wokeFrom} and ${wokeBy}`);
  assert.strictEqual(snoozed[0].ended, waiting.ended);
});

// Waking a snoozed wait ends its 'snoozed' span while the wait goes on.
test('stats: waking a snoozed wait ends its snoozed span', async t => {
  let home;
  const base = await serve(t, {}, h => home = h);
  const spans = () => JSON.parse(execFileSync('sqlite3', ['-json', path.join(home, 'data/stats.sqlite'),
    "SELECT kind, ended FROM spans WHERE session = 's1' AND kind IN ('waiting', 'snoozed', 'sleeping') ORDER BY rowid"], { encoding: 'utf8' }) || '[]');
  const turn = name => post(base, '/event', { session_id: 's1', hook_event_name: name, cwd: '/work/s1', last_assistant_message: 'Done.' });
  await turn('UserPromptSubmit');
  await turn('Stop');
  await until(() => spans().some(s => s.kind === 'waiting'), 'the wait to be logged');
  await post(base, '/snooze', { id: 's1', snoozed: true });
  await until(() => spans().some(s => s.kind === 'snoozed'), 'a snoozed span');
  await post(base, '/snooze', { id: 's1', snoozed: false });
  const done = await until(() => { const all = spans(); return all.find(s => s.kind === 'snoozed').ended && all; }, 'waking to end the snoozed span');
  assert.deepStrictEqual(done.map(s => [s.kind, !!s.ended]), [['waiting', false], ['snoozed', true]]);
});

// The stale switch used to be saved as "graveyard"; a settings.json from then must still turn the stale PRs off.
test('an old "graveyard" setting is read as "stale"', async t => {
  const base = await serve(t, { 'data/settings.json': '{"graveyard": false}' });
  const { settings } = await snapshot(base);
  assert.strictEqual(settings.stale, false);
  assert.strictEqual('graveyard' in settings, false);
});

const sql = (db, q) => JSON.parse(execFileSync('sqlite3', ['-json', db, q], { encoding: 'utf8' }) || '[]');

// A restart: the log already has three PRs on the stale list, and the restarted lantern sees a session whose branch owns
// one of them, which takes it off the stale list though nobody touched the PR. Only the one someone did touch (updated
// today) was revived. A stand-in gh answers the PR query.
// PRs on o/r, in GitHub's form, and a stand-in gh that answers the PR query with `mine` as my open PRs, next to a git repo
// on branch feat whose origin is o/r: a session working there is one the refresh looks at.
const prUrl = n => `https://github.com/o/r/pull/${n}`, iso = t => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z'); // GitHub's form, no milliseconds
const prNode = (n, updatedAt, headRefName = `b${n}`) => ({ url: prUrl(n), number: n, title: `PR ${n}`, state: 'OPEN', isDraft: true, updatedAt, headRefName, repository: { name: 'r', nameWithOwner: 'o/r' } });
// With `held`, gh answers one query for each call to `release()`, so a test decides when each refresh lands. A query
// still held when the test files are cleaned up gives up, so a test that fails doesn't leave gh waiting.
function ghRepo(mine, held = false) {
  const dir = fs.mkdtempSync(path.join(tmp, 'gh-')), repo = path.join(dir, 'repo'), gh = path.join(dir, 'gh'), go = path.join(dir, 'go');
  fs.writeFileSync(path.join(dir, 'prs.json'), JSON.stringify({ data: { reviews: { nodes: [] }, closed: { nodes: [] }, mine: { nodes: mine } } }));
  if (!held) fs.writeFileSync(go, '');
  fs.writeFileSync(gh, `#!/bin/sh\nwhile [ ! -e '${go}' ] && [ -d '${dir}' ]; do /bin/sleep 0.05; done\n${held ? `/bin/rm '${go}'\n` : ''}exec /bin/cat '${path.join(dir, 'prs.json')}'\n`, { mode: 0o755 });
  fs.mkdirSync(repo);
  for (const args of [['init', '-q', '-b', 'feat'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], ['remote', 'add', 'origin', 'https://github.com/o/r.git']]) execFileSync('git', ['-C', repo, ...args]);
  return { gh, repo, release: () => fs.writeFileSync(go, '') };
}
// The log line a refresh writes when a session takes on a PR.
const appeared = (session, n) => `INSERT INTO events (time, kind, session, data) VALUES (${Date.now() - 3600000}, 'pr', '${session}', '{"url":"${prUrl(n)}","change":"appeared","need":"draft"}');`;
const prChanges = db => sql(db, "SELECT session, json_extract(data, '$.url') AS url, json_extract(data, '$.change') AS change FROM events WHERE kind = 'pr' ORDER BY rowid");

test('stats: a session owning a stale PR again after a restart isn\'t a revival, someone touching it is', async t => {
  const url = prUrl, node = prNode, old = iso(Date.now() - 30 * 86400000);
  // 1 is owned by the session's branch and still quiet, 2 stays stale, 3 was touched today
  const { gh, repo } = ghRepo([node(1, old, 'feat'), node(2, old), node(3, iso(Date.now()))]);
  const entered = [1, 2, 3].map(n => `INSERT INTO events (time, kind, data) VALUES (${Date.now() - 86400000}, 'stale', '{"url":"${url(n)}","change":"entered"}');`).join('');
  let home = '';
  const base = await serve(t, { 'data/stats.sqlite': statsLog([['server', null, Date.now() - 2 * 86400000, Date.now() - 3600000]], entered) }, h => home = h, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  const db = path.join(home, 'data/stats.sqlite'), left = () => sql(db, "SELECT json_extract(data, '$.url') AS url, json_extract(data, '$.how') AS how FROM events WHERE kind = 'stale' AND json_extract(data, '$.change') = 'left'");
  await until(() => left().length, 'the touched PR to leave the stale list'); // the refresh reached the log
  assert.ok(sql(db, "SELECT 1 FROM events WHERE kind = 'pr' AND json_extract(data, '$.change') = 'appeared'").length, 'the session owned PR 1');
  assert.deepStrictEqual(left(), [{ url: url(3), how: 'revived' }]);
  assert.deepStrictEqual(sql(db, "SELECT count(*) AS n FROM events WHERE kind = 'stale' AND json_extract(data, '$.change') = 'entered'"), [{ n: 3 }], 'nothing entered again');
});

// A PR the gh account made (so, one of the sessions' own) is never a review request, though its session asks for my review of
// it. And every one of them no session owns is a wisp at once, whatever its age; only the week-old ones are stale: they alone
// enter the stale log and count in the stats gauge.
test('a PR I made is no review request, and is a wisp from the first day, stale only after a week', async t => {
  const old = iso(Date.now() - 30 * 86400000), fresh = iso(Date.now() - 3600000);
  const { gh, repo } = ghRepo([prNode(1, fresh), prNode(2, old)]);
  fs.writeFileSync(path.join(path.dirname(gh), 'prs.json'), JSON.stringify({ data: { mine: { nodes: [prNode(1, fresh), prNode(2, old)] }, closed: { nodes: [] },
    reviews: { nodes: [prNode(1, fresh), { ...prNode(3, fresh), author: { login: 'octo' } }] } } }));
  let home = '';
  const base = await serve(t, {}, h => home = h, { LANTERN_GH: gh, LANTERN_GAUGE_SECONDS: '0.2' });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  const s = await until(async () => { const s = await snapshot(base); return s.reviews?.length && s.stale?.length && s; }, 'a refresh');
  assert.deepStrictEqual(s.reviews.map(r => r.label), ['r#3'], 'only the other author\'s request');
  assert.deepStrictEqual(s.stale.map(p => p.label), ['r#2', 'r#1'], 'both wisps, oldest first');
  const db = path.join(home, 'data/stats.sqlite');
  const gauge = await until(() => sql(db, 'SELECT stale FROM gauges ORDER BY rowid DESC LIMIT 1')[0]?.stale === 1 && true, 'a gauge counting just the week-old one');
  assert.ok(gauge);
  assert.deepStrictEqual(sql(db, "SELECT json_extract(data, '$.url') AS url FROM events WHERE kind = 'stale' AND json_extract(data, '$.change') = 'entered'"), [{ url: prUrl(2) }]);
});

// A restart where the session's hooks reach the lantern before seeding does: the session is made from a hook event, so it
// reads the PRs it created back from its transcript as seeding would, and keeps owning the one it made. Before, it owned
// none of them until the next restart, logging each as a stray and then as appeared again hours later.
test('stats: a session the hooks bring back still owns the PRs it created', async t => {
  const id = UUID(8), file = `.claude/projects/-work-8/${id}.jsonl`, { gh, repo } = ghRepo([prNode(1, iso(Date.now()))]); // its branch has no PR
  const made = [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'gh pr create --draft --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: prUrl(1) + '\n' }] } }];
  let home = '';
  const base = await serve(t, { 'data/stats.sqlite': statsLog([['server', null, Date.now() - 2 * 3600000, Date.now() - 60000]], appeared(id, 1)), [file]: jsonl([user('Fix it'), ...made]) },
    h => { // too old for seeding to find, so the hook event is what brings it in
      home = h;
      const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
      fs.utimesSync(path.join(h, file), dayAgo, dayAgo);
    }, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: repo, transcript_path: path.join(home, file), prompt: 'go' });
  await post(base, '/settings', { github: true });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.github), 'a refresh to look at the session');
  assert.deepStrictEqual(s.github.map(p => p.url), [prUrl(1)]);
  assert.deepStrictEqual(prChanges(path.join(home, 'data/stats.sqlite')), [{ session: id, url: prUrl(1), change: 'appeared' }], 'no stray, no second appeared');
});

// A session parked on firefly's channel (it wakes the session when the checks finish) ends its turn with nothing open:
// "Nothing yet. Your review request comes when CI is green." While a check run is going on its PR, that's waiting on CI, not
// on me, through the idle nudge too; once a refresh sees them done, it's a finished turn on me. `ciRepo` is a session in a
// repo on branch feat, whose PR 1 has its checks at `checks` (a rollup as GitHub's query answers it); `setChecks` changes
// them for the next refresh, and `refresh` asks for one.
const run = status => ({ __typename: 'CheckRun', status });
const RUNNING = { state: 'PENDING', contexts: { nodes: [run('COMPLETED'), run('IN_PROGRESS')] } }, DONE = { state: 'SUCCESS', contexts: { nodes: [run('COMPLETED')] } };
async function ciRepo(t, checks, env = {}) {
  const { gh, repo } = ghRepo([]), prs = path.join(path.dirname(gh), 'prs.json');
  const setChecks = rollup => fs.writeFileSync(prs, JSON.stringify({ data: { reviews: { nodes: [] }, closed: { nodes: [] }, mine: { nodes: [{ ...prNode(1, iso(Date.now()), 'feat'), isDraft: false, commits: { nodes: [{ commit: { committedDate: iso(Date.now() - 60000), statusCheckRollup: rollup } }] } }] } } }));
  setChecks(checks);
  const base = await serve(t, {}, () => {}, { LANTERN_GH: gh, ...env });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'push it' });
  await post(base, '/settings', { github: true });
  await until(async () => (await s1(base))?.github?.[0]?.running === (checks === RUNNING), 'the refresh to see the checks');
  const hang = () => fs.rmSync(path.join(path.dirname(gh), 'go')); // gh waits for it (ghRepo), so every refresh from now on never answers
  return { base, setChecks, hang, refresh: () => post(base, '/settings', { github: true }), stop: msg => post(base, '/event', { session_id: 's1', hook_event_name: 'Stop', cwd: repo, last_assistant_message: msg }) };
}
const shownState = async base => (({ state, note }) => [state, note])(await s1(base));
const ciSeen = (base, running) => until(async () => (await s1(base)).github[0].running === running, `a refresh to see the checks ${running ? 'running' : 'done'}`);

// And once it has landed, a re-run (a workflow a comment starts, Update branch) doesn't lift it again: the wait is over.
test('a turn that ends with nothing to ask while its PR\'s checks run waits on CI, through the idle nudge, and lands once they finish', async t => {
  const { base, setChecks, refresh, stop } = await ciRepo(t, RUNNING);
  await stop('Nothing yet. Your review request comes when CI is green.');
  assert.deepStrictEqual(await shownState(base), ['paused', 'Waiting on CI']);
  await post(base, '/event', { session_id: 's1', hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
  assert.deepStrictEqual(await shownState(base), ['paused', 'Waiting on CI']);
  setChecks(DONE); await refresh(); await ciSeen(base, false);
  assert.deepStrictEqual(await shownState(base), ['waiting', 'Finished its turn']);
  setChecks(RUNNING); await refresh(); await ciSeen(base, true);
  assert.deepStrictEqual(await shownState(base), ['waiting', 'Finished its turn'], 'a re-run after it landed');
});

test('a turn that asks something while its PR\'s checks run still needs me', async t => {
  const { base, stop } = await ciRepo(t, RUNNING);
  await stop('CI is still running. Should I merge it once it\'s green?');
  assert.deepStrictEqual(await shownState(base), ['waiting', 'Asks: Should I merge it once it\'s green?']);
});

// A push just before the Stop: the last refresh still says the checks are done, and the push's checks are only in GitHub's
// next answer. The Stop asks for that refresh itself, and the turn waits on it rather than landing (a chime) and taking off.
test('checks a push started reach the session through the refresh its Stop asks for, and it never lands in between', async t => {
  const { base, setChecks, stop } = await ciRepo(t, DONE);
  setChecks(RUNNING);
  await stop('Pushed. Your review request comes when CI is green.');
  assert.deepStrictEqual(await shownState(base), ['paused', 'Waiting on CI'], 'waiting on the refresh');
  const seen = [];
  await until(async () => { const s = await s1(base); seen.push(s.state); return s.github[0].running; }, 'the Stop\'s refresh to see the checks running');
  assert.deepStrictEqual([...new Set(seen)], ['paused']);
  assert.deepStrictEqual(await shownState(base), ['paused', 'Waiting on CI']);
});

// The refresh the Stop asked for never answers (a hung gh, GitHub down): the turn waits on it only briefly, then needs me.
test('a finished turn whose refresh never answers needs me once the refresh wait is over', async t => {
  const { base, hang, stop } = await ciRepo(t, DONE, { LANTERN_REFRESH_WAIT_SECONDS: '1', LANTERN_SWEEP_SECONDS: '0.2' });
  hang();
  await stop('Pushed. Your review request comes when CI is green.');
  assert.deepStrictEqual(await shownState(base), ['paused', 'Waiting on CI'], 'waiting on the refresh');
  await until(async () => (await s1(base)).state === 'waiting', 'the refresh wait to run out', 5000);
  assert.deepStrictEqual(await shownState(base), ['waiting', 'Finished its turn']);
});

// extension#7098: every check run done, but the commit status e2e-test-summary pending until someone re-adds the `test` label.
// That's a gate waiting on a person, not CI running, so the finished turn needs me once the Stop's refresh says so.
test('a pending commit status with every check run done is no CI running: the finished turn needs me', async t => {
  const { base, stop } = await ciRepo(t, { state: 'PENDING', contexts: { nodes: [run('COMPLETED'), { __typename: 'StatusContext' }] } });
  await stop('Nothing yet. Your review request comes when CI is green.');
  await until(async () => (await s1(base)).state === 'waiting', 'the Stop\'s refresh to land it');
  assert.deepStrictEqual(await shownState(base), ['waiting', 'Finished its turn']);
});

// A check run stuck in the queue doesn't hold the session forever: past TASK_FRESH_MS from the Stop, the sweep lands it.
test('a check stuck pending lets its session go once the turn is past the task freshness', async t => {
  const { base, stop } = await ciRepo(t, RUNNING, { LANTERN_TASK_FRESH_SECONDS: '2', LANTERN_SWEEP_SECONDS: '0.2' });
  await stop('Nothing yet. Your review request comes when CI is green.');
  assert.deepStrictEqual(await shownState(base), ['paused', 'Waiting on CI']);
  await until(async () => (await s1(base)).state === 'waiting', 'the sweep to let it go');
  assert.deepStrictEqual(await shownState(base), ['waiting', 'Finished its turn']);
});

// Turning GitHub status off takes the PRs away, and with them the wait, straight away rather than at the next sweep.
test('turning GitHub status off lands a session waiting on CI at once', async t => {
  const { base, stop } = await ciRepo(t, RUNNING);
  await stop('Nothing yet. Your review request comes when CI is green.');
  assert.deepStrictEqual(await shownState(base), ['paused', 'Waiting on CI']);
  await post(base, '/settings', { github: false });
  assert.deepStrictEqual(await shownState(base), ['waiting', 'Finished its turn']);
});

// The race that test can't reach: a refresh that goes out while the joining session is still reading its PRs back, and
// lands after. Refreshes leave a session out until its read is done; otherwise that refresh gives it no PRs and logs the
// one it made as a stray. A long transcript full of `gh pr create` mentions (each one parsed) keeps the read going while
// the refresh goes out, and gh holds each refresh's answer until the test lets it go. A second session in another checkout,
// owning nothing, shows when the refresh has landed.
test('stats: a refresh that goes out while a joining session reads its PRs back leaves its PRs alone', async t => {
  const id = UUID(8), file = `.claude/projects/-work-8/${id}.jsonl`, { gh, repo, release } = ghRepo([prNode(1, iso(Date.now()))], true);
  const other = fs.mkdtempSync(path.join(tmp, 'other-'));
  for (const args of [['init', '-q', '-b', 'quiet'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], ['remote', 'add', 'origin', 'https://github.com/o/r.git']]) execFileSync('git', ['-C', other, ...args]);
  const made = [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'gh pr create --draft --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: prUrl(1) + '\n' }] } }];
  const talk = JSON.stringify(answer('Then gh pr create opens it.')) + '\n';
  let home = '';
  const base = await serve(t, { 'data/stats.sqlite': statsLog([['server', null, Date.now() - 2 * 3600000, Date.now() - 60000]], appeared(id, 1)),
    [file]: talk.repeat(200000) + jsonl([user('Fix it'), ...made]) }, h => {
    home = h;
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    fs.utimesSync(path.join(h, file), dayAgo, dayAgo);
  }, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's2', hook_event_name: 'UserPromptSubmit', cwd: other, prompt: 'go' });
  await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: repo, transcript_path: path.join(home, file), prompt: 'go' });
  await post(base, '/settings', { github: true });
  await until(async () => (await snapshot(base)).sessions.find(x => x.id === id)?.created?.length, 'the PR read to finish', 60000);
  release();
  const landed = await until(async () => { const s = (await snapshot(base)).sessions; return s.find(x => x.id === 's2')?.github && s; }, 'the refresh to land');
  assert.strictEqual(landed.find(x => x.id === id).github, undefined, 'the refresh went out while the PR read was still going, so it left the session out');
  release(); // the refresh the finished read asked for
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.github?.length), 'a refresh to look at the session');
  assert.deepStrictEqual(s.github.map(p => p.url), [prUrl(1)]);
  assert.deepStrictEqual(prChanges(path.join(home, 'data/stats.sqlite')), [{ session: id, url: prUrl(1), change: 'appeared' }], 'no stray, no second appeared');
});

// Reading back the PRs a session created can take seconds (an orchestrator's subagents run to gigabytes, many of them
// quoting `gh pr create` in briefs), and moths took 7 to 13 seconds to appear after a launch while seeding waited on it.
// Seeded sessions go out first and their PRs follow. A long transcript full of `gh pr create` mentions keeps the read going.
test('seeded sessions go out before the PRs they created are read back, and those follow', async t => {
  const id = UUID(8), talk = JSON.stringify(answer('Then gh pr create opens it.')) + '\n';
  const made = [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'gh pr create --draft --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: prUrl(1) + '\n' }] } }];
  // made early in the session, so the read has to go through the whole transcript to find it
  const base = await serve(t, { [`.claude/projects/-work/${id}.jsonl`]: jsonl([user('Fix it'), ...made]) + talk.repeat(200000) + jsonl([answer('Done.')]) });
  const first = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id), 'the transcript to be seeded', 60000);
  assert.strictEqual(first.created, undefined, 'the session went out before its PRs were read back');
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.created), 'its PRs to be read back', 60000);
  assert.deepStrictEqual(s.created, [prUrl(1)]);
});

// Each line the PR read parses is let go as it moves on. The parser hands back autoreleased objects, and the read ran
// as one block with no pool of its own, so it held every line until it finished: 950 MB at each launch of the app.
test('reading back the PRs a session created doesn\'t hold every line it parsed', async t => {
  const id = UUID(8), talk = JSON.stringify(answer('Then gh pr create opens it. ' + 'x'.repeat(8000))) + '\n';
  const made = [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'gh pr create --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: prUrl(1) + '\n' }] } }];
  const base = await serve(t, { [`.claude/projects/-work/${id}.jsonl`]: jsonl([user('Fix it')]) + talk.repeat(10000) + jsonl([...made, answer('Done.')]) });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.created), 'its PRs to be read back', 60000);
  assert.deepStrictEqual(s.created, [prUrl(1)]); // the read went all the way through
  const [, n, unit] = execFileSync('footprint', [String(t.server.pid)], { encoding: 'utf8', timeout: 10000 }).match(/phys_footprint_peak: ([\d.]+) (KB|MB|GB)/);
  const peak = n * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit];
  assert.ok(peak < 50, `the server peaked at ${peak} MB reading 80 MB of transcript lines`);
});

// A session that joins while a refresh is out (adopted, say) isn't in that refresh's answer. Until one looks at it, it
// keeps the PRs it owned rather than dropping them as strays. Here s2 works outside any git repo, so no refresh ever looks
// at it, while s1 in the repo makes the refreshes run.
test('stats: a session no refresh has looked at keeps the PRs it owned', async t => {
  const { gh, repo } = ghRepo([prNode(1, iso(Date.now()))]);
  let home = '';
  const base = await serve(t, { 'data/stats.sqlite': statsLog([['server', null, Date.now() - 2 * 3600000, Date.now() - 60000]], appeared('s2', 1)) }, h => home = h, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's2', hook_event_name: 'UserPromptSubmit', cwd: path.join(home, 'elsewhere'), prompt: 'go' });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  await until(async () => (await snapshot(base)).sessions.find(x => x.id === 's1' && x.github), 'a refresh to reach the log'); // the log is written as the answer lands
  assert.deepStrictEqual(prChanges(path.join(home, 'data/stats.sqlite')), [{ session: 's2', url: prUrl(1), change: 'appeared' }], 'no stray');
});

// A firefly's exit says how its PR went: one the session owned that is now merged or closed stays in its list with that
// need, the need it had before, and when the change was seen, while one that just vanished is dropped. A PR that's new
// carries when it was first seen, and one whose need changes says what it was and when it changed. The stats log still has one merged and one closed, with no need change to either.
test('a PR that leaves the list merged or closed stays a while saying so', async t => {
  const { gh, repo } = ghRepo([prNode(1, iso(Date.now()), 'feat'), prNode(2, iso(Date.now())), prNode(3, iso(Date.now())), prNode(4, iso(Date.now()))]);
  const id = UUID(9), file = `.claude/projects/-work-9/${id}.jsonl`, made = n => [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: { command: 'gh pr create --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${n}`, content: prUrl(n) + '\n' }] } }];
  let home = '';
  const base = await serve(t, { [file]: jsonl([user('Fix it'), ...made(2), ...made(3), ...made(4)]) }, h => home = h, { LANTERN_GH: gh });
  const before = Date.now();
  await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: repo, transcript_path: path.join(home, file), prompt: 'go' });
  await post(base, '/settings', { github: true });
  const first = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.github?.length === 4), 'a refresh to find all four');
  for (const p of first.github) assert.ok(p.seen >= before && p.since === p.seen && p.was === undefined, `first seen now: ${JSON.stringify(p)}`);
  const at = Date.now();
  fs.writeFileSync(path.join(path.dirname(gh), 'prs.json'), JSON.stringify({ data: { reviews: { nodes: [] }, mine: { nodes: [{ ...prNode(3, iso(Date.now())), isDraft: false }] },
    closed: { nodes: [{ url: prUrl(1), state: 'MERGED' }, { url: prUrl(2), state: 'CLOSED' }] } } }));
  await post(base, '/settings', { github: true });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.github?.length === 3), 'a refresh to see them go');
  const seen = new Set(first.github.map(p => p.seen));
  assert.deepStrictEqual(s.github.map(p => [p.url, p.need, p.was, seen.has(p.seen)]).sort(),
    [[prUrl(1), 'merged', 'draft', true], [prUrl(2), 'closed', 'draft', true], [prUrl(3), 'waiting', 'draft', true]], 'PR 4 just went');
  for (const p of s.github) assert.ok(p.since >= at, `the change is timed from when it was seen: ${p.since} vs ${at}`);
  const changes = prChanges(path.join(home, 'data/stats.sqlite')).map(c => [c.url, c.change]);
  assert.deepStrictEqual(changes.filter(([, c]) => c !== 'appeared').sort(), [[prUrl(1), 'merged'], [prUrl(2), 'closed'], [prUrl(3), 'need'], [prUrl(4), 'gone']]);
  // a third refresh with the same answer, inside the minute: both stay as they were (the title change marks the refresh as done)
  fs.writeFileSync(path.join(path.dirname(gh), 'prs.json'), JSON.stringify({ data: { reviews: { nodes: [] }, mine: { nodes: [{ ...prNode(3, iso(Date.now())), isDraft: false, title: 'PR 3 again' }] },
    closed: { nodes: [{ url: prUrl(1), state: 'MERGED' }, { url: prUrl(2), state: 'CLOSED' }] } } }));
  await post(base, '/settings', { github: true });
  const again = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.github?.some(p => p.title === 'PR 3 again')), 'a third refresh');
  assert.deepStrictEqual(again.github.map(p => [p.url, p.need, p.since]).sort(), s.github.map(p => [p.url, p.need, p.since]).sort(), 'merged and closed are kept, with the same since');
  assert.deepStrictEqual(prChanges(path.join(home, 'data/stats.sqlite')).map(c => [c.url, c.change]).filter(([, c]) => c !== 'appeared').sort(),
    changes.filter(([, c]) => c !== 'appeared').sort(), 'and the log still has one merged and one closed');
});

// The PRs that ask for my review carry the need a session's PRs do (prNeed): a failing check, a draft, a plain open PR.
test('reviews: each PR asking for my review carries its need', async t => {
  const { gh, repo } = ghRepo([]);
  const check = state => ({ commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] } });
  fs.writeFileSync(path.join(path.dirname(gh), 'prs.json'), JSON.stringify({ data: { mine: { nodes: [] }, closed: { nodes: [] }, reviews: { nodes: [
    { ...prNode(1, iso(Date.now())), ...check('FAILURE') }, { ...prNode(2, iso(Date.now())), author: { login: 'octo' }, baseRefName: 'b1' }, { ...prNode(3, iso(Date.now())), isDraft: false }] } } }));
  const base = await serve(t, {}, () => {}, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  const { reviews } = await until(async () => { const s = await snapshot(base); return s.reviews?.length === 3 && s; }, 'a refresh to list the reviews');
  assert.deepStrictEqual(reviews.map(r => [r.label, r.need, r.author]), [['r#1', 'failing', null], ['r#2', 'draft', 'octo'], ['r#3', 'waiting', null]], 'the author comes along (null when GitHub has none)');
  assert.deepStrictEqual(reviews.map(r => [r.head, r.base]), [['b1', null], ['b2', 'b1'], ['b3', null]], 'and its branches, which stack the list');
});

test('POST /desk/priority sets one PR\'s priority, leaving the rest; 2 clears; a bad value or url is 400; an ended PR is not kept; pages hear it', async t => {
  const a = 'https://github.com/o/r/pull/1', b = 'https://github.com/o/r/pull/2', ended = 'https://github.com/o/r/pull/7';
  const files = { 'data/settings.json': JSON.stringify({ reviewPriority: { [a]: 1 } }),
    '.firefly/reviews/o__r__7.json': JSON.stringify({ repo: 'o/r', pr: 7, title: 'x', kind: 'review', status: 'ready', head: 'h', at: '2026-11-01T10:00:00Z', closed: { state: 'merged', at: '2026-11-02T10:00:00Z' } }) };
  const base = await serve(t, files);
  await until(async () => (await snapshot(base)).desk?.records?.length === 1, 'the desk record');
  const set = async body => (await post(base, '/desk/priority', body)).status, held = async () => (await snapshot(base)).settings.reviewPriority;
  let text = ''; // a page already connected: its settings events so far
  const req = http.get(base + '/events', res => res.on('data', chunk => { text += chunk; }));
  t.after(() => req.destroy());
  const heard = () => [...text.matchAll(/^event: settings\ndata: (.*)$/gm)].map(m => JSON.parse(m[1]).reviewPriority);
  await until(() => heard().length, 'the page to connect');
  assert.strictEqual(await set({ url: b, priority: 0 }), 204);
  assert.deepStrictEqual(await held(), { [a]: 1, [b]: 0 }, 'one set, the other left alone (0 is a real value)');
  await until(() => heard().at(-1)?.[a] === 1 && heard().at(-1)?.[b] === 0, 'the connected page to hear a settings event');
  assert.strictEqual(await set({ url: a, priority: 2 }), 204);
  assert.deepStrictEqual(await held(), { [b]: 0 }, '2 clears');
  assert.strictEqual(await set({ url: b, priority: null }), 204);
  assert.deepStrictEqual(await held(), {}, 'null clears too');
  assert.strictEqual(await set({ url: ended, priority: 1 }), 204);
  assert.deepStrictEqual(await held(), {}, 'a merged PR is not stored');
  for (const bad of [{ url: a, priority: 4 }, { url: a, priority: 'high' }, { url: a, priority: true }, { url: 'nope', priority: 1 }, { url: a + 'x', priority: 1 }, { priority: 1 }])
    assert.strictEqual(await set(bad), 400, JSON.stringify(bad));
  assert.deepStrictEqual(await held(), {}, 'a refusal changes nothing');
});

test('reviews: a priority is kept in settings.json, defaults to 2 (not stored), survives a restart, outlives leaving the list, and drops once its PR is merged or closed', async t => {
  const { gh, repo } = ghRepo([]);
  const files = { 'data/settings.json': '{"reviewPriority": {"https://github.com/o/r/pull/9": 0}}',
    '.firefly/reviews/o__r__7.json': JSON.stringify({ repo: 'o/r', pr: 7, title: 'x', kind: 'review', status: 'ready', head: 'h', at: '2026-11-01T10:00:00Z', closed: { state: 'merged', at: '2026-11-02T10:00:00Z' } }) };
  fs.writeFileSync(path.join(path.dirname(gh), 'prs.json'), JSON.stringify({ data: { mine: { nodes: [] }, closed: { nodes: [] }, reviews: { nodes: [prNode(1, iso(Date.now())), prNode(3, iso(Date.now()))] } } }));
  const home = { home: null };
  const base = await serve(t, files, h => { home.home = h; }, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  const { reviews } = await until(async () => { const s = await snapshot(base); return s.reviews?.length === 2 && s; }, 'the reviews');
  assert.deepStrictEqual((await snapshot(base)).settings.reviewPriority, { 'https://github.com/o/r/pull/9': 0 }, 'what settings.json held shows');
  const [a, b] = reviews.map(r => r.url);
  assert.strictEqual((await post(base, '/settings', { reviewPriority: { [a]: 0, [b]: 2, 'https://github.com/o/r/pull/9': 1, [a + 'x']: 3, nope: 'x' } })).status, 204);
  assert.deepStrictEqual((await snapshot(base)).settings.reviewPriority, { [a]: 0, 'https://github.com/o/r/pull/9': 1, [a + 'x']: 3 }, 'the default 2 is not kept, 0 is a real value, and a PR out of the list (state unknown) keeps its priority');
  assert.strictEqual((await post(base, '/settings', { reviewPriority: { [a]: 0, [b]: 1, 'https://github.com/o/r/pull/7': 1 } })).status, 204);
  assert.deepStrictEqual((await snapshot(base)).settings.reviewPriority, { [a]: 0, [b]: 1 }, 'PR 7 is marked merged in the desk: its priority drops');
  assert.strictEqual((await post(base, '/settings', { reviewPriority: { [a]: 3, [b]: 4 } })).status, 204);
  assert.deepStrictEqual((await snapshot(base)).settings.reviewPriority, { [a]: 3 }, '4 is out of range'); await post(base, '/settings', { reviewPriority: { [a]: 0 } });
  const saved = path.join(home.home, 'data/settings.json');
  await until(() => JSON.stringify(JSON.parse(fs.readFileSync(saved, 'utf8')).reviewPriority) === JSON.stringify({ [a]: 0 }), 'the last save to land (the first one had a at 0 too)');
});

// Saves reach settings.json in the order they were made: a burst of changes leaves on disk what the server holds, never an older save
// that landed last.
test('settings: a burst of saves leaves settings.json as the last one made it', async t => {
  let home = '';
  const base = await serve(t, {}, h => home = h);
  const saved = path.join(home, 'data/settings.json');
  for (let round = 0; round < 20; round++) {
    await Promise.all(Array.from({ length: 40 }, (_, i) => post(base, '/settings', { reviewPriority: { 'https://github.com/o/r/pull/9': [1, 3, 0][i % 3] } })));
    const held = (await snapshot(base)).settings.reviewPriority;
    // the writes are off the main queue and 40 deep, so how long they take to drain is the machine's; the file ends on `held` or never does
    await until(() => JSON.stringify(JSON.parse(fs.readFileSync(saved, 'utf8')).reviewPriority) === JSON.stringify(held), `settings.json to reach ${JSON.stringify(held)} in round ${round}`, 5000);
  }
});

// gh as GitHub answers a search for review requests: the requests of the login the query names (`@me` is the account gh runs as, the
// agent's), a page at a time as `first` and `after` ask, with every query it gets logged.
function ghRequests(requests) {
  const { gh, repo } = ghRepo([]), dir = path.dirname(gh), log = path.join(dir, 'queries.log');
  fs.writeFileSync(path.join(dir, 'requests.json'), JSON.stringify(requests));
  fs.writeFileSync(gh, `#!${process.execPath}
const fs = require('fs'), q = process.argv.find(a => a.startsWith('query=')).slice(6), asked = JSON.parse(fs.readFileSync('${dir}/requests.json', 'utf8'));
fs.appendFileSync('${log}', q + '\\n');
const data = { mine: { nodes: [] }, closed: { nodes: [] } };
for (const m of q.matchAll(/(\\w+): search\\(query: "([^"]*)", type: ISSUE, first: (\\d+)(?:, after: "(\\d+)")?/g)) {
  const [, name, query, first, after] = m, who = /(?:review-requested|assignee):(\\S+)/.exec(query)?.[1];
  if (name !== 'reviews' && name !== 'assigned') continue;
  const all = asked[(name === 'assigned' ? 'assigned:' : '') + (who === '@me' ? 'agent' : who)] || [], from = Number(after || 0), page = all.slice(from, from + Number(first));
  data[name] = { pageInfo: { hasNextPage: from + page.length < all.length, endCursor: String(from + page.length) }, nodes: page };
}
console.log(JSON.stringify({ data }));
`, { mode: 0o755 });
  return { gh, repo, queries: () => fs.readFileSync(log, 'utf8') };
}
// The review list is the person's requests, not the agent account gh may run as: the login comes from the settings, only requests
// addressed to it count (not its teams'), and the list pages past one page's worth.
test('reviews: the list is the configured login\'s requests, every page of them', async t => {
  const { gh, repo, queries } = ghRequests({ agent: [prNode(900, iso(Date.now()))], dace: Array.from({ length: 30 }, (_, i) => prNode(i + 1, iso(Date.now()))) });
  const base = await serve(t, {}, () => {}, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  await until(async () => (await snapshot(base)).reviews?.length === 1, 'a refresh as the account gh runs as');
  assert.match(queries(), /user-review-requested:@me/);
  await post(base, '/settings', { githubLogin: 'dace' });
  const { reviews } = await until(async () => { const s = await snapshot(base); return s.reviews?.length === 30 && s; }, "a refresh to list all of dace's requests");
  assert.ok(reviews.every(r => r.label !== 'r#900'), "the agent's request is not dace's");
  assert.match(queries(), /user-review-requested:dace/);
  assert.match(queries(), /reviewed-by:dace/);
  assert.match(queries(), /after: "25"/);
  await post(base, '/settings', { githubLogin: 'a b' }).catch(() => {});
  assert.doesNotMatch(queries(), /user-review-requested:a b/, 'a login is a login, not a way into the query');
});

// The open PRs assigned to me join the review requests, marked, and one that also asks for my review is listed once, unmarked. The search
// leaves out the PRs I made (-author:@me: GitHub applies that, so the test checks the query).
test('reviews: PRs assigned to me join the list, marked, once each', async t => {
  const { gh, repo, queries } = ghRequests({
    dace: [prNode(1, iso(Date.now()))],
    'assigned:dace': [prNode(1, iso(Date.now())), { ...prNode(2, iso(Date.now())), author: { login: 'octo' } }],
  });
  const base = await serve(t, {}, () => {}, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true, githubLogin: 'dace' });
  const { reviews } = await until(async () => { const s = await snapshot(base); return s.reviews?.length === 2 && s; }, 'a refresh to list the reviews and the assigned');
  assert.deepStrictEqual(reviews.map(r => [r.label, r.assigned ?? false]).sort(), [['r#1', false], ['r#2', true]], 'r#1 is both: once, and a request');
  assert.match(queries(), /assignee:dace -author:@me/, 'the PRs I made are left out');
  await post(base, '/settings', { reviews: false });
  const asks = () => queries().split('query {').slice(1), before = asks().length; // a refresh under way when it went off may still ask
  await post(base, '/settings', { githubLogin: 'dace2' }); // a refresh, now with the reviews off
  await until(async () => asks().length > before && !asks().at(-1).includes('assignee:') && !asks().at(-1).includes('review-requested:'), 'a refresh with reviews off asks for neither');
});

// A review request that ends leaves its firefly the way a PR's does: merged and closed as they say, one I reviewed (still open)
// like a merge, and one withdrawn without my review just drops out.
test('reviews: an ended request stays a minute with how it ended', async t => {
  const { gh, repo } = ghRepo([]), answer = f => fs.writeFileSync(path.join(path.dirname(gh), 'prs.json'), JSON.stringify({ data: { mine: { nodes: [] }, closed: { nodes: [] }, ...f } }));
  answer({ reviews: { nodes: [1, 2, 3, 4].map(n => prNode(n, iso(Date.now()))) } });
  const base = await serve(t, {}, () => {}, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  await until(async () => (await snapshot(base)).reviews?.length === 4, 'a refresh to list the reviews');
  // 1 merged without my review, 2 closed, 3 I reviewed and it is still open, 4 was withdrawn
  answer({ reviews: { nodes: [] }, requestedClosed: { nodes: [{ url: prUrl(1), state: 'MERGED' }, { url: prUrl(2), state: 'CLOSED' }] }, reviewed: { nodes: [{ url: prUrl(3), state: 'OPEN' }] } });
  await post(base, '/settings', { github: true });
  const { reviews } = await until(async () => { const s = await snapshot(base); return s.reviews?.some(r => r.need === 'merged') && s; }, 'a refresh to see them end');
  assert.deepStrictEqual(reviews.map(r => [r.label, r.need]).sort(), [['r#1', 'merged'], ['r#2', 'closed'], ['r#3', 'merged']]);
});

// Feedback is waiting on a PR when, after the newest commit, the last non-bot review or comment is from someone but its author and isn't an approval. It beats ready; the author's reply clears it until the reviewer speaks again.
test("a reviewer's last word since the newest commit makes feedback; a bot, the author's reply, an older review or an approval do not", async t => {
  const hour = 3600000, commit = Date.now() - 4 * hour, at = n => iso(commit + n * hour);
  const node = (n, reviews, extra = {}, comments = []) => ({ ...prNode(n, iso(Date.now())), isDraft: false, author: { login: 'me' }, ...extra,
    reviews: { nodes: reviews.map(([who, state, when, type = 'User']) => ({ author: { __typename: type, login: who }, state, submittedAt: when })) },
    comments: { nodes: comments.map(([who, when, type = 'User']) => ({ author: { __typename: type, login: who }, createdAt: when })) },
    commits: { nodes: [{ commit: { committedDate: iso(commit), statusCheckRollup: null } }] } });
  const cases = [
    ['feedback', node(1, [['you', 'COMMENTED', at(1)]])],
    ['feedback', node(2, [['you', 'COMMENTED', at(1)]], { reviewDecision: 'APPROVED' })], // beats ready
    ['feedback', node(3, [['you', 'APPROVED', at(1)], ['you', 'COMMENTED', at(2)]])],
    ['waiting', node(4, [['you', 'COMMENTED', at(1)], ['me', 'COMMENTED', at(2)]])], // the author's reply clears it
    ['feedback', node(16, [['you', 'COMMENTED', at(1)], ['me', 'COMMENTED', at(2)], ['you', 'COMMENTED', at(3)]])], // and the reviewer's next word brings it back
    ['waiting', node(17, [['you', 'COMMENTED', at(1)]], {}, [['me', at(2)]])], // a page comment from the author clears it too
    ['waiting', node(5, [['me', 'COMMENTED', at(1)]])],
    ['waiting', node(6, [['coderabbitai', 'COMMENTED', at(1), 'Bot']])],
    ['waiting', node(7, [['you', 'COMMENTED', at(-1)]])],
    ['waiting', node(8, [['you', 'PENDING', null]])],
    ['waiting', node(9, [['you', 'COMMENTED', at(1)], ['you', 'APPROVED', at(2)]])], // an approval clears it
    ['feedback', node(10, [], {}, [['you', at(1)]])], // a conversation comment counts
    ['waiting', node(11, [], {}, [['coderabbitai', at(1), 'Bot']])],
    ['waiting', node(12, [], {}, [['me', at(1)]])],
    ['waiting', node(13, [['you', 'APPROVED', at(2)]], {}, [['you', at(1)]])], // a comment, then an approval
    ['waiting', node(14, [], {}, [['you', at(-1)]])],
    ['feedback', node(15, [['you', 'APPROVED', at(1)]], {}, [['you', at(2)]])], // a comment after the approval
  ];
  const { gh, repo } = ghRepo(cases.map(([, c], i) => ({ ...c, url: prUrl(i + 1), number: i + 1 }))); // numbered in order
  const id = UUID(9), file = `.claude/projects/-work-9/${id}.jsonl`, made = n => [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: { command: 'gh pr create --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${n}`, content: prUrl(n) + '\n' }] } }];
  let home = '';
  const base = await serve(t, { [file]: jsonl([user('Fix it'), ...cases.flatMap((_, i) => made(i + 1))]) }, h => home = h, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: repo, transcript_path: path.join(home, file), prompt: 'go' });
  await post(base, '/settings', { github: true });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.github?.length === cases.length), 'a refresh to find them all');
  const need = Object.fromEntries(s.github.map(p => [p.url, p.need]));
  assert.deepStrictEqual(cases.map((_, i) => need[prUrl(i + 1)]), cases.map(c => c[0]));
});

// GitHub's GraphQL times out on a big `mine`, so it is asked a page at a time: a stand-in gh that holds the first PR on a first
// page (with a cursor) and the second only on the page asked for with that cursor. Both must show up.
test('mine is paged: PRs on the second page show too', async t => {
  const { gh, repo } = ghRepo([]);
  const dir = path.dirname(gh), page = (nodes, next) => JSON.stringify({ data: { reviews: { nodes: [] }, closed: { nodes: [] }, mine: { pageInfo: { hasNextPage: next, endCursor: next ? 'c1' : null }, nodes } } });
  fs.writeFileSync(path.join(dir, 'p1.json'), page([prNode(1, iso(Date.now()))], true));
  fs.writeFileSync(path.join(dir, 'p2.json'), page([prNode(2, iso(Date.now()))], false));
  fs.writeFileSync(gh, `#!/bin/sh\ncase "$*" in *'after: "c1"'*) exec /bin/cat '${dir}/p2.json';; *) exec /bin/cat '${dir}/p1.json';; esac\n`, { mode: 0o755 });
  const id = UUID(9), file = `.claude/projects/-work-9/${id}.jsonl`, made = n => [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: { command: 'gh pr create --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${n}`, content: prUrl(n) + '\n' }] } }];
  let home = '';
  const base = await serve(t, { [file]: jsonl([user('Fix it'), ...made(1), ...made(2)]) }, h => home = h, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: repo, transcript_path: path.join(home, file), prompt: 'go' });
  await post(base, '/settings', { github: true });
  const found = await until(async () => (await snapshot(base)).sessions.find(x => x.id === id && x.github?.length === 2), 'both pages to show');
  assert.deepStrictEqual(found.github.map(p => p.url).sort(), [prUrl(1), prUrl(2)]);
});

// GitHub sometimes answers the query with exit 0 and every list empty. That must not wipe the PRs: the last good answer holds
// until it ages out (LANTERN_GH_KEEP_SECONDS), and then a really empty account shows empty.
test('an empty GitHub answer after a good one keeps the PRs until the kept answer ages out', async t => {
  const dir = fs.mkdtempSync(path.join(tmp, 'gh-')), gh = path.join(dir, 'gh');
  const answer = (mine, closed) => fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ data: { reviews: { nodes: [] }, mine: { nodes: mine }, closed: { nodes: closed } } }));
  answer([prNode(31, iso(Date.now()))], [{ url: prUrl(90), state: 'MERGED' }]);
  fs.writeFileSync(gh, `#!/bin/sh\nexec /bin/cat '${dir}/a.json'\n`, { mode: 0o755 });
  const id = UUID(9);
  const files = { [`.claude/projects/-projects/${id}.jsonl`]: jsonl([user('Fix it'),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'gh pr create --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: prUrl(31) + '\n' }] } }]) };
  let home = '';
  const base = await serve(t, files, h => { home = h; fs.mkdirSync(path.join(h, 'projects/repo'), { recursive: true }); execFileSync('git', ['-C', path.join(h, 'projects/repo'), 'init', '-q', '-b', 'feat']); },
    { LANTERN_GH: gh, LANTERN_GH_KEEP_SECONDS: '2' });
  await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: path.join(home, 'projects/repo'), transcript_path: path.join(home, `.claude/projects/-projects/${id}.jsonl`), prompt: 'go' });
  await post(base, '/settings', { github: true });
  const prs = async () => (await snapshot(base)).sessions.find(x => x.id === id)?.github;
  await until(async () => (await prs())?.length === 1, 'the PR to show');
  answer([], []); // the blip
  await post(base, '/settings', { github: true });
  await wait(800);
  assert.strictEqual((await prs())?.length, 1, 'an empty answer does not wipe the PR');
  await wait(1500); // the kept answer is now older than 2s: the account really is empty
  await post(base, '/settings', { github: true });
  await until(async () => (await prs())?.length === 0, 'a really empty account to show empty');
  answer([prNode(31, iso(Date.now()))], []); // open PRs but no closed ones is a real answer, not a blip
  await post(base, '/settings', { github: true });
  await until(async () => (await prs())?.length === 1, 'open PRs without closed ones to show');
});

// One GitHub query failing (an expired token, a blip) must not freeze the others or make its own PRs vanish and fly back in:
// it keeps what it found last time while everything else refreshes. Two top folders under home are two queries.
test('a failing GitHub query keeps its own PRs while another folder\'s change still lands', async t => {
  const dir = fs.mkdtempSync(path.join(tmp, 'gh-')), gh = path.join(dir, 'gh');
  const answer = (file, n, isDraft, title = `PR ${n}`) => fs.writeFileSync(path.join(dir, file), JSON.stringify({ data: { reviews: { nodes: [] }, closed: { nodes: [] }, mine: { nodes: [{ ...prNode(n, iso(Date.now())), isDraft, title }] } } }));
  answer('work.json', 11, true); answer('projects.json', 21, true);
  fs.writeFileSync(gh, `#!/bin/sh\ncase "$(pwd)" in */work/*) f='${dir}/work';; *) f='${dir}/projects';; esac\n[ -f "$f.slow" ] && /bin/sleep 1.5\n[ -f "$f.fail" ] && exit 1\nexec /bin/cat "$f.json"\n`, { mode: 0o755 });
  const ids = { work: UUID(7), projects: UUID(8) }, pr = { work: 11, projects: 21 };
  const files = Object.fromEntries(Object.entries(ids).map(([name, id]) => [`.claude/projects/-${name}/${id}.jsonl`, jsonl([user('Fix it'),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'gh pr create --fill' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: prUrl(pr[name]) + '\n' }] } }])]));
  let home = '';
  const base = await serve(t, files, h => { home = h; for (const dir of ['work/aaa', 'work/repo', 'projects/repo']) { // aaa: another session in the work folder, that goes
    fs.mkdirSync(path.join(h, dir), { recursive: true });
    execFileSync('git', ['-C', path.join(h, dir), 'init', '-q', '-b', 'feat']);
  } }, { LANTERN_GH: gh, LANTERN_GH_KEEP_SECONDS: '4' });
  await post(base, '/event', { session_id: UUID(6), hook_event_name: 'UserPromptSubmit', cwd: path.join(home, 'work/aaa'), prompt: 'go' });
  for (const [name, id] of Object.entries(ids)) await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: path.join(home, name, 'repo'), transcript_path: path.join(home, `.claude/projects/-${name}/${id}.jsonl`), prompt: 'go' });
  await post(base, '/settings', { github: true });
  const prs = async name => (await snapshot(base)).sessions.find(x => x.id === ids[name])?.github;
  const first = await until(async () => { const w = await prs('work'), p = await prs('projects'); return w?.length === 1 && p?.length === 1 && { work: w, projects: p }; }, 'both folders to be asked');
  await post(base, '/event', { session_id: UUID(6), hook_event_name: 'SessionEnd' }); // the work query was asked from aaa so far, and now from repo: the same query
  fs.writeFileSync(path.join(dir, 'work.fail'), ''); // the work query fails from now on, and the projects one reports its PR as ready for review
  answer('projects.json', 21, false);
  await wait(1200); // a kept answer may be up to 4s old (LANTERN_GH_KEEP_SECONDS), so this one is
  const refresh = async title => { // a refresh, done once the projects PR carries this title
    answer('projects.json', 21, false, title);
    await post(base, '/settings', { github: true });
    return until(async () => { const p = await prs('projects'); return p?.[0]?.title === title && p; }, `a refresh to show ${title}`);
  };
  const projects = await refresh('PR 21 v1');
  assert.strictEqual(projects[0].was, 'draft');
  assert.deepStrictEqual(await prs('work'), first.work, 'the failed query\'s PR is kept just as it was: not gone, not new');
  // the query comes back
  const comesBack = async () => {
    fs.unlinkSync(path.join(dir, 'work.fail'));
    await post(base, '/settings', { github: true });
    const w = await until(async () => { const w = await prs('work'); return w?.length === 1 && w; }, 'work\'s PR to come back');
    fs.writeFileSync(path.join(dir, 'work.fail'), '');
    return w;
  };
  await comesBack();
  // GitHub turned off and on again while the query fails, and while a refresh that began before is still running (a slow
  // query): that refresh must not put its old answer back, so there's nothing to keep and work's PR is gone
  fs.writeFileSync(path.join(dir, 'work.slow'), '');
  await post(base, '/settings', { github: true }); // a refresh starts, and takes a while
  await wait(300);
  fs.unlinkSync(path.join(dir, 'work.slow')); // (the one running keeps its pause)
  await post(base, '/settings', { github: false });
  await until(async () => (await prs('work')) === undefined, 'GitHub off to clear the lists');
  await post(base, '/settings', { github: true });
  await until(async () => (await prs('work'))?.length === 0, 'work\'s PR to be gone after off and on');
  // the query comes back, then fails again: kept for 4s from its last good answer, not from the last failure
  const back = await comesBack();
  await wait(1000);
  await refresh('PR 21 v2');
  assert.deepStrictEqual(await prs('work'), back, 'about 1s on, still kept (it keeps 4s)');
  await wait(3200);
  await refresh('PR 21 v3');
  assert.deepStrictEqual(await prs('work'), [], 'over 4s on, no longer kept, though it was kept 3s ago');
});

// Séance and Ghostbuster count PRs, not events: one PR revived five times this week is one revival, and one PR leaving the
// stale list merged five times yesterday is one. Five different PRs closed today do make a Ghostbuster.
test('stats: Séance and Ghostbuster count each PR once', async t => {
  const today = Date.now() - 60000, yesterday = +yesterdayFrom(0) + 12 * 3600000;
  const left = (time, n, how) => `INSERT INTO events (time, kind, data) VALUES (${time}, 'stale', '{"url":"https://github.com/o/r/pull/${n}","change":"left","how":"${how}"}');`;
  const rows = [...Array(5)].map((_, i) => left(today, 1, 'revived') + left(today, 10 + i, 'closed') + left(yesterday, 2, 'merged')).join('');
  let home = '';
  await serve(t, { 'data/stats.sqlite': statsLog([['server', null, yesterday, today]], rows) }, h => home = h);
  const got = () => sql(path.join(home, 'data/stats.sqlite'), "SELECT id, day FROM achievements WHERE id IN ('seance', 'ghostbuster') ORDER BY day");
  const ghost = await until(() => got().length && got(), 'today\'s Ghostbuster to be awarded'); // the award pass ran, and judged yesterday first
  const day = new Date(today), key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  assert.deepStrictEqual(ghost, [{ id: 'ghostbuster', day: key }]);
});

// The page gets the first word of the name on the Claude Code account (for the candle's pencil, src/scene/pencil.ts), the
// display name if it has one, else the full name. With no CLAUDE_CONFIG_DIR, Claude Code keeps the account in ~/.claude.json.
const account = oauthAccount => JSON.stringify({ oauthAccount });
test('the page gets the first name off the Claude Code account', async t => {
  for (const [names, name] of [[{ displayName: 'jerrett smith', fullName: 'Someone Else' }, 'jerrett'], [{ displayName: ' \n', fullName: 'Jerrett\tSmith' }, 'Jerrett']]) {
    const base = await serve(t, { '.claude.json': account(names) }, () => {}, { CLAUDE_CONFIG_DIR: undefined });
    assert.strictEqual((await snapshot(base)).name, name, JSON.stringify(names));
  }
});

// With CLAUDE_CONFIG_DIR set, Claude Code keeps .claude.json in that folder, and the one in HOME is someone else's.
test('the first name comes from the .claude.json in CLAUDE_CONFIG_DIR when that\'s set', async t => {
  const base = await serve(t, { '.claude/.claude.json': account({ displayName: 'Jerrett' }), '.claude.json': account({ displayName: 'Stale' }) });
  assert.strictEqual((await snapshot(base)).name, 'Jerrett');
});

// A .claude.json that doesn't parse falls back to the Mac's own name.
test('a malformed .claude.json gives the Mac\'s first name', async t => {
  const base = await serve(t, { '.claude/.claude.json': '{"oauthAccount": {"displayName": "Jerrett"' });
  const mac = execFileSync('id', ['-F'], { encoding: 'utf8' }).trim().split(/\s+/)[0];
  assert.ok(mac, 'this Mac user has a full name to fall back to');
  assert.strictEqual((await snapshot(base)).name, mac);
});

// npm run preview: hooks only reach the live app, so a preview follows the app's /events and shows its sessions as they
// change, with their subagents, instead of finding its own.
test('a preview shows the live app\'s sessions as they change', async t => {
  const live = await serve(t);
  const preview = await serve(t, {}, () => {}, { LANTERN_MIRROR: live + '/events' });
  const shows = async () => (await snapshot(preview)).sessions.map(s => `${s.id} ${s.state} ${s.subagents.map(a => a.id)}`);
  await post(live, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await post(live, '/event', agentTool);
  await until(async () => (await shows()).join() === 's1 working a1', 'the preview to show the live session and its agent');
  await post(live, '/event', { session_id: 's1', hook_event_name: 'Stop', cwd: '/w', last_assistant_message: 'Done.' });
  await until(async () => (await shows()).join() === 's1 waiting a1', 'the preview to follow its turn ending');
  await post(live, '/event', { session_id: 's1', hook_event_name: 'SessionEnd' });
  await until(async () => (await shows()).length === 0, 'the preview to drop the ended session');
});

// A preview's sessions are the app's, so snoozing and waking in a preview happen in the app, and the preview shows them
// in the app's next list like anything else. (A server not following an app snoozes its own: the snooze replay.)
test('a preview snoozes and wakes sessions in the app, and shows the app\'s word', async t => {
  const live = await serve(t);
  // a preview starts with a copy of the app's settings, here from a day s1 was snoozed: the app's word wins over it
  const preview = await serve(t, { 'data/settings.json': JSON.stringify({ snoozed: ['s1'] }) }, () => {}, { LANTERN_MIRROR: live + '/events' });
  const shows = async base => (await snapshot(base)).sessions.map(s => `${s.id} ${s.state}${s.snoozed ? ' snoozed' : ''}`).join();
  await post(live, '/event', { session_id: 's1', hook_event_name: 'Stop', cwd: '/w', last_assistant_message: 'Done.' });
  await until(async () => await shows(preview) === 's1 waiting', 'the preview to show the waiting session');
  for (const [snoozed, after, next] of [[true, 's1 waiting snoozed', 's2'], [false, 's1 waiting', 's3']]) {
    assert.strictEqual((await post(preview, '/snooze', { id: 's1', snoozed })).status, 204, `snoozed: ${snoozed}`);
    assert.strictEqual((await shows(live)).split(',')[0], after, `the app after snoozed: ${snoozed}`);
    await until(async () => (await shows(preview)).split(',')[0] === after, `the preview to show ${after}`);
    // the app's next list (another session's turn): that session in it proves the preview took it, and it still agrees
    await post(live, '/event', { session_id: next, hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
    await until(async () => (await shows(preview)).includes(next), 'the preview to take the app\'s next list');
    assert.strictEqual((await shows(preview)).split(',')[0], after, `the preview after the app's next list, snoozed: ${snoozed}`);
  }
});

// With the app not answering, a snooze fails rather than landing on a copy the app's next list would replace.
test('a snooze in a preview whose app isn\'t answering fails', async t => {
  const preview = await serve(t, {}, () => {}, { LANTERN_MIRROR: 'http://127.0.0.1:9/events' });
  assert.strictEqual((await post(preview, '/snooze', { id: 's1', snoozed: true })).status, 502);
});

// The app's next list would replace anything the preview seeded, but that can be a while, so it seeds none. Here the app
// never answers, and a server without the mirror seeds the same transcript, to show the seeding had time to happen.
test('a preview following the app seeds no sessions of its own', async t => {
  const files = { [`.claude/projects/-w/${UUID(2)}.jsonl`]: jsonl([user('Mine')]) };
  const [preview, control] = await Promise.all([serve(t, files, () => {}, { LANTERN_MIRROR: 'http://127.0.0.1:9/events' }), serve(t, files)]);
  await until(async () => (await snapshot(control)).sessions.length, 'the transcript to be seeded without the mirror');
  await wait(500);
  assert.deepStrictEqual((await snapshot(preview)).sessions, []);
});

// The app's stream carries other messages too (the PR lists, settings), each named by an event line; only the unnamed
// one is the sessions. And when the stream ends, the preview reconnects and takes the list the new stream starts with.
test('a preview takes only the sessions from the app\'s stream, and reconnects when it ends', async t => {
  let connections = 0;
  const app = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (++connections === 1) res.end('data: [{"id":"s1","state":"working"}]\n\nevent: reviews\ndata: [{"id":"pr","url":"https://github.com/o/r/pull/1"}]\n\n'); // the PR list last, so taking it would stick until the reconnect
    else res.write('data: [{"id":"s2","state":"waiting"}]\n\n'); // left open, as the app does
  });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const preview = await serve(t, {}, () => {}, { LANTERN_MIRROR: `http://127.0.0.1:${/** @type {import('net').AddressInfo} */ (app.address()).port}/events` });
  const seen = new Set();
  await until(async () => {
    const ids = (await snapshot(preview)).sessions.map(s => s.id).join();
    seen.add(ids);
    return ids === 's2';
  }, 'the preview to show the second stream\'s sessions');
  assert.ok(connections >= 2, `the preview connected ${connections} time(s)`);
  assert.ok(![...seen].some(ids => ids.includes('pr')), `the PR list showed up as sessions: ${[...seen].join(' | ')}`);
});

// The card shows how long each PR has been open, from its createdAt, through gh (the token path asks the same query).
test('a session\'s PRs carry when each was opened', async t => {
  const opened = iso(Date.now() - 3 * 86400000), { gh, repo } = ghRepo([{ ...prNode(1, iso(Date.now()), 'feat'), createdAt: opened }]);
  // GitHub answers only what's asked: without createdAt in the query, the PR comes back without it
  const asked = path.join(path.dirname(gh), 'asked');
  fs.writeFileSync(asked, `#!/bin/sh\ncase "$*" in *createdAt*) exec '${gh}' ;; *) exec /usr/bin/sed 's/,"createdAt":"[^"]*"//' '${path.join(path.dirname(gh), 'prs.json')}' ;; esac\n`, { mode: 0o755 });
  const base = await serve(t, {}, () => {}, { LANTERN_GH: asked });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  const s = await until(async () => (await snapshot(base)).sessions.find(x => x.id === 's1' && x.github?.length), 'the session\'s PR');
  assert.deepStrictEqual(s.github.map(p => [p.url, p.createdAt]), [[prUrl(1), opened]]);
});
// A stand-in firefly: an event stream the server subscribes to. `send` writes an event to every open stream. With `flap`,
// each stream ends as soon as it starts, before saying anything.
async function fakeLanternPR(t, flap = false) {
  const streams = new Set();
  let connections = 0;
  const server = http.createServer((req, res) => {
    connections++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (flap) return res.end();
    res.write(': hello\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  let id = 0;
  return {
    url: `http://127.0.0.1:${/** @type {import('net').AddressInfo} */ (server.address()).port}/events`,
    send: (event, payload = {}) => { id++; for (const r of streams) r.write(`id: ${id}\ndata: ${JSON.stringify({ id, event, payload })}\n\n`); },
    connections: () => connections,
  };
}
// A server with GitHub on and one session owning a PR, whose stand-in gh counts its calls: one per refresh. Resolves once
// the first refresh has landed; `settled` waits out the others startup asks for (seeding asks for one too).
async function counted(t, extra = {}) {
  const { gh, repo } = ghRepo([prNode(1, iso(Date.now()), 'feat')]), log = path.join(path.dirname(gh), 'calls'), counting = path.join(path.dirname(gh), 'counting');
  fs.writeFileSync(counting, `#!/bin/sh\necho >> '${log}'\nexec '${gh}' "$@"\n`, { mode: 0o755 });
  const base = await serve(t, {}, () => {}, { LANTERN_GH: counting, ...extra });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  await until(async () => (await snapshot(base)).sessions.find(x => x.id === 's1' && x.github?.length), 'the first refresh');
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0;
  return { base, calls };
}
const settled = async calls => {
  for (let n = -1, tries = 0; n !== calls(); await wait(2000)) if (n = calls(), ++tries > 5) throw new Error('refreshes kept coming');
};
const lines = (t, re) => t.output().split('\n').filter(l => re.test(l));

test('a firefly event about a PR refreshes GitHub within a couple of seconds, an issue\'s comment doesn\'t', async t => {
  const bus = await fakeLanternPR(t), { calls } = await counted(t, { FIREFLY_URL: bus.url });
  await until(() => lines(t, /^firefly connected/).length, 'the server to subscribe');
  await settled(calls);
  const before = calls();
  bus.send('issue_comment', { issue: { number: 3 } });
  await wait(2500); // longer than the 1.5s a refresh waits for the rest of a burst
  assert.strictEqual(calls(), before, 'a comment on an issue changes nothing Lantern shows');
  bus.send('pull_request_review', { pull_request: { number: 1 } });
  await until(() => calls() > before, 'the event to refresh', 5000);
});

test('a burst of firefly events is one refresh', async t => {
  const bus = await fakeLanternPR(t), { calls } = await counted(t, { FIREFLY_URL: bus.url });
  await until(() => lines(t, /^firefly connected/).length, 'the server to subscribe');
  await settled(calls);
  const before = calls();
  for (let i = 0; i < 10; i++) bus.send('check_run');
  await until(() => calls() > before, 'the burst to refresh', 5000);
  await wait(2500);
  assert.strictEqual(calls(), before + 1);
});

// A firefly that answers and hangs up at once (restarting, say) is no connection: each try waits longer than the last,
// none is logged as connected, and none brings a refresh.
test('a firefly that keeps hanging up straight away is retried with backoff, quietly, with no refreshes', async t => {
  const bus = await fakeLanternPR(t, true), { calls } = await counted(t, { FIREFLY_URL: bus.url });
  await settled(calls);
  const before = calls(), tries = bus.connections();
  await wait(7000); // backing off from 1s, doubling, is at most 3 more tries in 7s; without it, about 7
  assert.ok(bus.connections() - tries <= 3, `${bus.connections() - tries} tries in 7s`);
  assert.strictEqual(calls(), before, 'no refreshes');
  assert.deepStrictEqual(lines(t, /firefly/), []);
});

test('without firefly the server refreshes GitHub as before and logs nothing about it', async t => {
  const { base, calls } = await counted(t); // the harness turns the stream off; counted waits for a refresh
  assert.ok(calls() && (await snapshot(base)).sessions.length, 'the server refreshed and still answers');
  await wait(3000); // a few tries, had it been on
  assert.deepStrictEqual(lines(t, /firefly/), []);
});

// What the card shows of an agent: its job from the meta file, its model by name from its transcript's `model` attachment (a real
// one's first 19 lines, test/fixtures/agent-head, text redacted: attachment.identity.marketingName, 8 lines in), and its
// start from when the transcript was made.
const HEAD_AGENT = 'a9aa21de9d268559e', HEAD = fs.readFileSync(path.join(__dirname, `fixtures/agent-head/agent-${HEAD_AGENT}.jsonl`), 'utf8');
const HEAD_META = JSON.stringify({ agentType: 'opus-implement', description: 'Build card direction E into the real card' });
const headOf = a => a && [a.description, a.type, a.model, Math.round(a.started)];
const headWant = file => ['Build card direction E into the real card', 'opus-implement', 'Opus 5.5', Math.round(fs.statSync(file).birthtimeMs)];
test('a hooked agent gets its job, model and start time from its meta file and transcript head', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  const dir = path.join(home, '.claude/projects/-w/s1/subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${HEAD_AGENT}.jsonl`), HEAD);
  fs.writeFileSync(path.join(dir, `agent-${HEAD_AGENT}.meta.json`), HEAD_META);
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await agentFire(base, home, { ...agentTool, agent_id: HEAD_AGENT, agent_type: 'opus-implement' });
  const got = await until(async () => { const a = (await s1(base)).subagents[0]; return a?.model && a; }, 'the agent\'s model');
  assert.deepStrictEqual(headOf(got), headWant(path.join(dir, `agent-${HEAD_AGENT}.jsonl`)));
});
test('an agent whose model lands after its SubagentStart gets it at its next hook', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  const dir = path.join(home, '.claude/projects/-w/s1/subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${HEAD_AGENT}.meta.json`), HEAD_META);
  const head = HEAD.split('\n'), model = head.findIndex(l => l.includes('"type":"model","identity"'));
  fs.writeFileSync(path.join(dir, `agent-${HEAD_AGENT}.jsonl`), head.slice(0, model).join('\n') + '\n'); // before its model is written
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'SubagentStart', cwd: '/w', agent_id: HEAD_AGENT, agent_type: 'opus-implement' });
  const first = await until(async () => { const a = (await s1(base)).subagents[0]; return a?.description && a; }, 'the agent\'s job');
  assert.strictEqual(first.model, undefined, 'not written yet');
  fs.writeFileSync(path.join(dir, `agent-${HEAD_AGENT}.jsonl`), HEAD);
  await agentFire(base, home, { ...agentTool, agent_id: HEAD_AGENT, agent_type: 'opus-implement' });
  await until(async () => (await s1(base)).subagents[0]?.model === 'Opus 5.5', 'the model from the next hook');
});
// Which line answers for the model: with the replies and request lines gone, only the model attachment can (its
// identity's name, with a note like "(1M context)" cut); with the attachment gone (a fork), only its first reply.
const headLines = HEAD.split('\n').filter(l => !l.includes('"type":"api-request'));
const attachmentOnly = headLines.filter(l => !l.includes('"type":"assistant"')).join('\n'), fork = headLines.filter(l => !l.includes('"type":"model","identity"')).join('\n');
test('the model comes from the model attachment, or a fork\'s first reply, and a note in brackets is dropped', async t => {
  let home;
  const base = await serve(t, {}, h => home = h, agentEnv(600));
  const dir = path.join(home, '.claude/projects/-w/s1/subagents');
  fs.mkdirSync(dir, { recursive: true });
  assert.ok(!attachmentOnly.includes('"model":"claude') && attachmentOnly.includes('"marketingName":"Opus 5.5"'), 'only the attachment names it');
  assert.ok(fork.includes('"model":"claude-opus-5-5"') && !fork.includes('marketingName'), 'only the reply names it');
  fs.writeFileSync(path.join(dir, 'agent-aattach.jsonl'), attachmentOnly.replace('"marketingName":"Opus 5.5"', '"marketingName":"Sonnet 5.5"'));
  fs.writeFileSync(path.join(dir, 'agent-anoted.jsonl'), attachmentOnly.replace('"marketingName":"Opus 5.5"', '"marketingName":"Opus 5.5 (1M context)"'));
  fs.writeFileSync(path.join(dir, 'agent-afork.jsonl'), fork.replace('"model":"claude-opus-5-5"', '"model":"claude-haiku-4-5-20251001"'));
  await agentFire(base, home, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  for (const id of ['aattach', 'anoted', 'afork']) await agentFire(base, home, { ...agentTool, agent_id: id });
  await until(async () => (await s1(base)).subagents.map(a => a.model).join() === 'Sonnet 5.5,Opus 5.5,Haiku 4.5', 'each agent\'s model by name');
});
test('an agent found after a restart gets its model and real start time too', async t => {
  const id = UUID(4), dir = `.claude/projects/-work-4/${id}/subagents`;
  let home;
  const base = await serve(t, { ...transcript(id, [user('Build it')]), [`${dir}/agent-${HEAD_AGENT}.jsonl`]: HEAD, [`${dir}/agent-${HEAD_AGENT}.meta.json`]: HEAD_META }, h => {
    home = h;
    const later = new Date(Date.now() + 60e3); // its last write differs from when it was made (an earlier mtime would move the birth back too)
    fs.utimesSync(path.join(h, `${dir}/agent-${HEAD_AGENT}.jsonl`), later, later);
  });
  const got = await until(async () => { const a = (await snapshot(base)).sessions.find(x => x.id === id)?.subagents[0]; return a?.model && a; }, 'the seeded agent\'s model');
  assert.deepStrictEqual(headOf(got), headWant(path.join(home, `${dir}/agent-${HEAD_AGENT}.jsonl`)));
});

// About 1 in 200 agents switch models mid-run; the card shows the one it's on now, the newest in its transcript's tail,
// which every sweep reads again. A tail with no model in it (a huge tool result) leaves the model as it was: the
// attachment near the start is only for an agent with no model yet, since after a switch it names the old one. A reply
// Claude Code made up (<synthetic>, an API error) names none.
const reply = model => JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text: 'redacted' }] } });
const filler = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(140 * 1024) }] } }); // past the 128 KB tail
test('an agent that switches models shows the one it\'s on now, through a huge tool result and a made-up reply', async t => {
  const id = UUID(5), file = `.claude/projects/-work-5/${id}/subagents/agent-${HEAD_AGENT}.jsonl`;
  let home;
  const base = await serve(t, { ...transcript(id, [user('Build it')]), [file]: HEAD + filler + '\n' }, h => home = h, agentEnv(600));
  const model = async () => (await snapshot(base)).sessions.find(x => x.id === id)?.subagents[0]?.model;
  await until(async () => await model() === 'Opus 5.5', 'its first model, from the start, with no model in the tail');
  fs.appendFileSync(path.join(home, file), reply('claude-sonnet-5') + '\n' + reply('<synthetic>') + '\n');
  await until(async () => await model() === 'Sonnet 5', 'the model it switched to, from a sweep');
  fs.appendFileSync(path.join(home, file), filler + '\n');
  await wait(600); // several sweeps
  assert.strictEqual(await model(), 'Sonnet 5', 'still the model it switched to, not the one it started on');
});

test('page files always revalidate: Cache-Control no-cache, and a 304 when the ETag still matches', async t => {
  const base = await serve(t);
  const script = '/assets/' + fs.readdirSync(path.join(ROOT, 'dist', 'assets')).find(f => f.endsWith('.js')); // npm test builds first
  for (const url of ['/', '/index.html', script, '/icon.png']) {
    const res = await fetch(base + url);
    assert.strictEqual(res.status, 200, url);
    assert.strictEqual(res.headers.get('cache-control'), 'no-cache', url);
    const again = await fetch(base + url, { headers: { 'If-None-Match': res.headers.get('etag') } });
    assert.strictEqual(again.status, 304, url);
    assert.strictEqual(again.headers.get('cache-control'), 'no-cache', url);
    assert.strictEqual((await fetch(base + url, { headers: { 'If-None-Match': '"other"' } })).status, 200, url);
  }
  assert.strictEqual((await fetch(base + '/assets/nope.js')).status, 404);
});

// A Vite build in dist/ (dist/index.html and hashed files under dist/assets/) becomes the web root, and a change to anything
// in it reloads open windows. Without dist/index.html the page is a 503 that retries.
const webRoot = files => {
  const dir = fs.mkdtempSync(path.join(tmp, 'web-'));
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); }
  return dir;
};
const versionsOf = (t, base) => {
  const versions = [];
  const req = http.get(base + '/events', res => {
    let text = '';
    res.on('data', chunk => {
      text += chunk;
      const parts = text.split('\n\n'); text = parts.pop();
      for (const b of parts) if (b.includes('event: version')) versions.push(b.match(/event: version\ndata: (.*)$/m)[1]);
    });
  });
  t.after(() => req.destroy());
  return versions;
};
test('a Vite build in dist/ is the web root: its files get their content types, a vanished file is a 404, and a change reloads windows', async t => {
  const web = webRoot({ 'index.html': 'CHECKOUT', 'icon.png': 'CHECKOUT ICON', 'dist/index.html': 'BUILT', 'dist/assets/app-1a.js': 'js', 'dist/assets/app-1a.css': 'css',
    'dist/favicon.svg': 'svg', 'dist/assets/font-2.woff2': 'font', 'dist/manifest.json': '{}', 'dist/assets/app-1a.js.map': '{}', 'dist/notes.txt': 'txt' });
  const base = await serve(t, {}, () => {}, { LANTERN_WEB: web });
  const get = async (url, headers) => fetch(base + url, { headers });
  for (const [url, type, body] of [['/', 'text/html; charset=utf-8', 'BUILT'], ['/index.html', 'text/html; charset=utf-8', 'BUILT'], ['/?panel', 'text/html; charset=utf-8', 'BUILT'],
    ['/assets/app-1a.js', 'text/javascript; charset=utf-8', 'js'], ['/assets/app-1a.css', 'text/css; charset=utf-8', 'css'], ['/favicon.svg', 'image/svg+xml', 'svg'],
    ['/assets/font-2.woff2', 'font/woff2', 'font'], ['/manifest.json', 'application/json', '{}'], ['/assets/app-1a.js.map', 'application/json', '{}']]) {
    const res = await get(url);
    assert.strictEqual(res.status, 200, url);
    assert.strictEqual(res.headers.get('content-type'), type, url);
    assert.strictEqual(res.headers.get('cache-control'), 'no-cache', url);
    assert.strictEqual(await res.text(), body, url);
    assert.strictEqual((await get(url, { 'If-None-Match': res.headers.get('etag') })).status, 304, url);
  }
  // nothing else: the checkout's own files, unknown types, folders and ways out of dist/ are all 404
  for (const url of ['/icon.png', '/notes.txt', '/assets', '/assets/', '/assets/nope.js', '/.hidden.js', '/assets/.x.js']) assert.strictEqual((await get(url)).status, 404, url);
  for (const url of ['/assets/../../index.html', '/../index.html', '/assets/../../icon.png', '/..%2findex.html']) { // fetch tidies these, so send them as they are
    const res = await new Promise((done, fail) => http.get({ host: new URL(base).hostname, port: new URL(base).port, path: url }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => done({ status: r.statusCode, body: b })); }).on('error', fail));
    assert.ok(res.status === 404 && !/CHECKOUT/.test(res.body), `${url} gave ${res.status} ${res.body}`);
  }
  // the API is untouched
  assert.strictEqual((await get('/stats')).status, 200);
  const versions = versionsOf(t, base);
  await until(() => versions.length, 'the first version');
  fs.rmSync(path.join(web, 'dist/assets/app-1a.js')); // a rebuild replaced a hashed file
  assert.strictEqual((await get('/assets/app-1a.js')).status, 404, 'the replaced file');
  const at = new Date(Date.now() + 60000); // clearly newer than the files above, whatever the clock's granularity
  fs.writeFileSync(path.join(web, 'dist/assets/app-2b.js'), 'js2');
  fs.utimesSync(path.join(web, 'dist/assets/app-2b.js'), at, at);
  await until(() => versions.length > 1, 'a version event after a file in dist/ was added');
  assert.strictEqual(await (await get('/assets/app-2b.js')).text(), 'js2');
  assert.strictEqual(new Set(versions).size, 2);
  // a rebuild that empties dist/ for a moment: the page waits (503), it doesn't fall back to the checkout's index.html
  fs.rmSync(path.join(web, 'dist/index.html'));
  for (const url of ['/', '/index.html']) {
    const res = await get(url);
    const body = await res.text();
    assert.ok(res.status === 503 && !/CHECKOUT/.test(body), `${url} gave ${res.status}`);
    assert.match(body, /http-equiv="refresh"/, `${url}: a page that lands in the gap tries again by itself`);
  }
  fs.writeFileSync(path.join(web, 'dist/index.html'), 'BUILT AGAIN');
  assert.strictEqual(await (await get('/')).text(), 'BUILT AGAIN');
});
test('without dist/index.html the page waits (503) and the checkout is not served', async t => {
  const web = webRoot({ 'index.html': 'CHECKOUT', 'icon.png': 'CHECKOUT ICON', 'dist/assets/app-1a.js': 'js' });
  const base = await serve(t, {}, () => {}, { LANTERN_WEB: web });
  for (const url of ['/', '/index.html']) {
    const res = await fetch(base + url);
    assert.strictEqual(res.status, 503, url);
    assert.doesNotMatch(await res.text(), /CHECKOUT/, url);
  }
  assert.strictEqual((await fetch(base + '/icon.png')).status, 404);
  assert.strictEqual(await (await fetch(base + '/assets/app-1a.js')).text(), 'js');
});

test('a rebuild that empties dist/ for a moment neither reloads windows into the gap nor leaves one stuck there', async t => {
  const web = webRoot({ 'index.html': 'CHECKOUT', 'dist/index.html': 'BUILT 1', 'dist/assets/app-1.js': 'js1' });
  const base = await serve(t, {}, () => {}, { LANTERN_WEB: web });
  const versions = versionsOf(t, base);
  await until(() => versions.length, 'the first version');
  // what `vite build --watch` does: empty dist/ (its folder stays), then write the new files
  for (const f of fs.readdirSync(path.join(web, 'dist'))) fs.rmSync(path.join(web, 'dist', f), { recursive: true });
  const landed = await fetch(base + '/'); // a window that reloads right now
  assert.strictEqual(landed.status, 503);
  assert.match(await landed.text(), /http-equiv="refresh"/);
  await wait(2500); // a couple of the server's one-second version checks
  assert.strictEqual(versions.length, 1, 'no reload while dist/ is empty');
  fs.mkdirSync(path.join(web, 'dist/assets'));
  fs.writeFileSync(path.join(web, 'dist/assets/app-2.js'), 'js2');
  fs.writeFileSync(path.join(web, 'dist/index.html'), 'BUILT 2');
  await until(() => versions.length > 1, 'the reload once the new build is there');
  assert.strictEqual(await (await fetch(base + '/')).text(), 'BUILT 2');
  assert.strictEqual(await (await fetch(base + '/assets/app-2.js')).text(), 'js2');
});

// The app keeps dist/ built by running `vite build --watch` in the checkout it serves, when that has Vite and a config (a
// preview or test server only does when asked, as LANTERN_BUILD, since only the app should). A stand-in vite logs where and
// how it ran; it exits at once (which shows the restart), or with `stay` keeps running, as the real one does.
const fakeVite = (config, vite, stay) => {
  const dir = webRoot({ 'index.html': '<!doctype html>' });
  if (config) fs.writeFileSync(path.join(dir, 'vite.config.js'), '');
  if (vite) {
    fs.mkdirSync(path.join(dir, 'node_modules/.bin'), { recursive: true });
    // a TERM that lands before the sleep has started must still end it, so the trap leaves rather than going on to wait
    const body = stay ? 'echo $$ > "$HERE/../../vite.pid"\ntrap \'kill $! 2>/dev/null; exit\' TERM\n/bin/sleep 120 </dev/null >/dev/null 2>&1 &\nwait\n' : '';
    fs.writeFileSync(path.join(dir, 'node_modules/.bin/vite'), `#!/bin/sh\nHERE=\${0%/*}\necho "$PWD $* $PATH" >> "$HERE/../../vite.log"\n${body}`, { mode: 0o755 });
  }
  return dir;
};
const viteLog = dir => fs.existsSync(path.join(dir, 'vite.log')) ? fs.readFileSync(path.join(dir, 'vite.log'), 'utf8').trim().split('\n') : [];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// a stand-in for node, in a folder of its own that the watcher's PATH should start with
const fakeNode = () => { const dir = fs.mkdtempSync(path.join(tmp, 'node-')); fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\n', { mode: 0o755 }); return dir; };
test('the app runs vite build --watch only in a checkout that has vite and its config, never in a preview, and brings it back when it exits', async t => {
  const [ready, noConfig, noVite, preview, noNode] = [fakeVite(true, true), fakeVite(false, true), fakeVite(true, false), fakeVite(true, true), fakeVite(true, true)];
  const noShell = path.join(fs.mkdtempSync(path.join(tmp, 'sh-')), 'shell'); // a login shell that finds no node
  fs.writeFileSync(noShell, '#!/bin/sh\n', { mode: 0o755 });
  const env = { LANTERN_NODE: path.join(fakeNode(), 'node') };
  await serve(t, {}, () => {}, { LANTERN_WEB: preview }); // no LANTERN_BUILD
  await serve(t, {}, () => {}, { LANTERN_WEB: noNode, LANTERN_BUILD: '1', SHELL: noShell }); // no node: said once, no vite
  for (const dir of [noConfig, noVite, ready]) await serve(t, {}, () => {}, { LANTERN_WEB: dir, LANTERN_BUILD: '1', ...env });
  await until(() => viteLog(ready).length >= 2, 'vite to start and come back after exiting');
  assert.ok(viteLog(ready)[0].startsWith(`${fs.realpathSync(ready)} build --watch `), viteLog(ready)[0]);
  for (const dir of [noConfig, noVite, preview, noNode]) assert.ok(!fs.existsSync(path.join(dir, 'vite.log')), `${dir} started a watcher`);
});
test('vite gets the node that LANTERN_NODE names, or else the one the login shell finds, first on its PATH', async t => {
  const [viaEnv, viaShell] = [fakeVite(true, true), fakeVite(true, true)];
  const [envNode, shellNode] = [fakeNode(), fakeNode()];
  const shell = path.join(fs.mkdtempSync(path.join(tmp, 'sh-')), 'shell'); // a login shell that chats before it answers
  fs.writeFileSync(shell, `#!/bin/sh\necho "Last login: never"\necho ${shellNode}/node\n`, { mode: 0o755 });
  await serve(t, {}, () => {}, { LANTERN_WEB: viaEnv, LANTERN_BUILD: '1', LANTERN_NODE: `${envNode}/node`, SHELL: shell });
  await serve(t, {}, () => {}, { LANTERN_WEB: viaShell, LANTERN_BUILD: '1', SHELL: shell });
  await until(() => viteLog(viaEnv).length && viteLog(viaShell).length, 'both to start vite');
  assert.ok(viteLog(viaEnv)[0].includes(` ${envNode}:`), viteLog(viaEnv)[0]);
  assert.ok(viteLog(viaShell)[0].includes(` ${shellNode}:`), viteLog(viaShell)[0]);
});
test('a login shell that leaves a background process holding its output does not stop node being found', async t => {
  const web = fakeVite(true, true), node = fakeNode(), dir = fs.mkdtempSync(path.join(tmp, 'sh-')), shell = path.join(dir, 'shell');
  fs.writeFileSync(shell, `#!/bin/sh\n/bin/sleep 60 &\necho $! > ${dir}/sleep.pid\necho ${node}/node\n`, { mode: 0o755 });
  t.after(() => { try { process.kill(Number(fs.readFileSync(path.join(dir, 'sleep.pid'), 'utf8')), 'SIGKILL'); } catch {} });
  await serve(t, {}, () => {}, { LANTERN_WEB: web, LANTERN_BUILD: '1', SHELL: shell });
  await until(() => viteLog(web).length, 'vite to start without waiting for the shell\'s background process', 10000);
  assert.ok(viteLog(web)[0].includes(` ${node}:`), viteLog(web)[0]);
});
test('the watcher stops with the server, and a watcher an earlier run left behind is stopped before a new one starts', async t => {
  const web = fakeVite(true, true, true), fake = `${fakeNode()}/node`;
  const pidFile = path.join(web, 'vite.pid'), recorded = path.join(web, 'node_modules/.lantern-vite.pid');
  // an orphan, as a crashed app leaves it: running, and named in the pid file
  const orphan = spawn(path.join(web, 'node_modules/.bin/vite'), ['build', '--watch'], { stdio: 'ignore' });
  t.after(() => { orphan.kill('SIGKILL'); try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch {} });
  await until(() => fs.existsSync(pidFile), 'the orphan to start');
  const orphanPid = Number(fs.readFileSync(pidFile, 'utf8'));
  fs.rmSync(pidFile);
  fs.writeFileSync(recorded, String(orphanPid));
  await serve(t, {}, () => {}, { LANTERN_WEB: web, LANTERN_BUILD: '1', LANTERN_NODE: fake });
  await until(() => !alive(orphanPid), 'the orphan to be stopped by the new watcher');
  const mine = await until(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8')), 'the new watcher');
  assert.notStrictEqual(mine, orphanPid);
  assert.ok(alive(mine), 'the new watcher runs');
  assert.strictEqual(Number(fs.readFileSync(recorded, 'utf8')), mine, 'the pid file names it');
  t.server.kill('SIGTERM'); // how the app is relaunched
  await until(() => !alive(mine), 'the watcher to stop with the server');
  assert.ok(!fs.existsSync(recorded), 'the pid file is gone');
});
// The app runs the server as its child, so quitting or crashing the app must not leave a server holding the port: the server
// notices its parent go and stops as it does on SIGTERM, closing the event log's open spans.
test('the server stops cleanly when whoever started it is killed (SIGKILL), as when the app crashes', async t => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-')), db = path.join(home, 'data/stats.sqlite');
  const env = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), LANTERN_DATA: path.join(home, 'data'), LANTERN_PORT: '0', LANTERN_WEB: ROOT, PATH: path.join(home, 'no-bin') };
  // a parent that can die without a word: a shell that starts the server and waits
  const parent = spawn('/bin/sh', ['-c', `"${BIN}" & echo "pid $!"; wait`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => parent.kill('SIGKILL'));
  let out = '';
  parent.stdout.on('data', chunk => out += chunk);
  const pid = Number(await until(() => out.match(/^pid (\d+)$/m)?.[1], 'the server\'s pid'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  const base = await until(() => out.match(/^Lantern lit at (\S+)$/m)?.[1], 'the server to start');
  const open = () => execFileSync('sqlite3', [db, "SELECT count(*) FROM spans WHERE kind = 'server' AND ended IS NULL"], { encoding: 'utf8' }).trim();
  await until(() => fs.existsSync(db) && open() === '1', 'the server span to open');
  parent.kill('SIGKILL');
  await until(() => !alive(pid), 'the server to stop with its parent', 10000);
  assert.strictEqual(execFileSync('sqlite3', [db, "SELECT json_extract(data, '$.how') FROM spans WHERE kind = 'server'"], { encoding: 'utf8' }).trim(), 'shutdown');
  await assert.rejects(fetch(base + '/stats'), 'nothing answers on its port');
});
test('the pid file only ever stops this checkout\'s vite, and only a stopping server\'s own pid is removed from it', async t => {
  const web = fakeVite(true, true, true), other = fakeVite(true, true, true), fake = `${fakeNode()}/node`;
  const recorded = path.join(web, 'node_modules/.lantern-vite.pid');
  // another project's vite, running on a pid the file names (as if the pid had been reused)
  const elsewhere = spawn(path.join(other, 'node_modules/.bin/vite'), ['build', '--watch'], { stdio: 'ignore' });
  t.after(() => elsewhere.kill('SIGKILL'));
  await until(() => fs.existsSync(path.join(other, 'vite.pid')), 'the other project\'s vite to start');
  const theirs = Number(fs.readFileSync(path.join(other, 'vite.pid'), 'utf8'));
  fs.writeFileSync(recorded, String(theirs));
  await serve(t, {}, () => {}, { LANTERN_WEB: web, LANTERN_BUILD: '1', LANTERN_NODE: fake });
  const mine = await until(() => fs.existsSync(path.join(web, 'vite.pid')) && Number(fs.readFileSync(path.join(web, 'vite.pid'), 'utf8')), 'this checkout\'s watcher');
  assert.ok(alive(theirs), 'the other project\'s vite was left alone');
  await until(() => fs.readFileSync(recorded, 'utf8') === String(mine), 'the server to record its watcher'); // it writes after the watcher starts
  // a newer app has taken over the pid file; this one stopping must not delete it
  fs.writeFileSync(recorded, '999999');
  t.server.kill('SIGTERM');
  await until(() => !alive(mine), 'the watcher to stop with the server');
  assert.strictEqual(fs.readFileSync(recorded, 'utf8'), '999999');
});

// The sessions pinned to the sidebar are a shared setting too: a list in the order they were pinned, each `{ id, chips }`
// with a live session's id or one already pinned (kept after it ends, so the sidebar can dim it), saved, and read back
// after a restart, where a pin whose session didn't come back goes (no window can show it or unpin it).
test('the pinned sessions are a list in the settings: toggled, kept in order with their PR view, refused when bad, and outlast a restart', async t => {
  let home;
  const base = await serve(t, {}, h => home = h);
  for (const id of ['s1', 's2', 's3']) await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  const pinned = async () => (await snapshot(base)).settings.pinned;
  const pin = async pins => (await post(base, '/settings', { pinned: pins })).status;
  const ids = (...xs) => xs.map(id => ({ id }));
  assert.strictEqual(await pin(ids('s2')), 204);
  assert.strictEqual(await pin([{ id: 's2', chips: true }, { id: 's1' }]), 204);
  assert.deepStrictEqual(await pinned(), [{ id: 's2', chips: true }, { id: 's1' }], 'in the order they were pinned, each with its PR view');
  assert.strictEqual(await pin([{ id: 's2', chips: true }, { id: 's1' }, { id: 's1', chips: true }]), 204);
  assert.deepStrictEqual(await pinned(), [{ id: 's2', chips: true }, { id: 's1' }], 'pinning one already pinned changes nothing');
  assert.strictEqual(await pin(ids('s2', 'nobody')), 400, 'an unknown session is refused');
  assert.strictEqual(await pin([{ id: 's2' }, { id: 3 }]), 400, 'so is an id that isn\'t a string');
  assert.strictEqual(await pin([{ id: 's2', chips: 1 }]), 400, 'and chips that aren\'t true or false');
  assert.strictEqual(await pin(['s2']), 400, 'and a pin that isn\'t an entry');
  assert.strictEqual(await pin({ id: 's2' }), 400, 'or pins that aren\'t a list');
  assert.deepStrictEqual(await pinned(), [{ id: 's2', chips: true }, { id: 's1' }], 'and leaves the pins alone');
  await post(base, '/event', { session_id: 's2', hook_event_name: 'SessionEnd', cwd: '/w' });
  await until(async () => !(await snapshot(base)).sessions.some(s => s.id === 's2'), 's2 to end');
  assert.strictEqual(await pin(ids('s2', 's1', 's3')), 204, 'an ended session already pinned stays as more are pinned');
  assert.deepStrictEqual(await pinned(), ids('s2', 's1', 's3'));
  assert.strictEqual(await pin(ids('s1', 's3')), 204);
  assert.strictEqual(await pin(ids('s1', 's3', 's2')), 400, 'but once unpinned, an ended session can\'t come back');
  assert.strictEqual(await pin([]), 204);
  assert.deepStrictEqual(await pinned(), [], 'an empty list unpins them all');
  await pin([{ id: 's3' }, { id: 's1', chips: true }]);
  const file = path.join(home, 'data/settings.json'), want = [{ id: 's3' }, { id: 's1', chips: true }];
  await until(() => { assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pinned, want); return true; }, 'the pins to be saved');
  // a restart: one pinned session comes back from its transcript, the other ended while Lantern was closed
  const back = '00000001-0000-4000-8000-000000000000', transcript = { [`.claude/projects/-work/${back}.jsonl`]: jsonl([user('Fix it'), answer('Fixed.'), turnEnd]) };
  const settings = { 'data/settings.json': JSON.stringify({ style: 'barrel', pinned: [{ id: 'gone' }, { id: back, chips: true }] }) };
  const again = await serve(t, { ...transcript, ...settings });
  await until(async () => (await snapshot(again)).sessions.some(s => s.id === back), 'the session to be seeded');
  await until(async () => { try { assert.deepStrictEqual((await snapshot(again)).settings.pinned, [{ id: back, chips: true }]); return true; } catch { return false; } }, 'the ended pin to go and the other to stay'); // in any key order
});

// Bookmarks are a shared setting like the pins, but each keeps what the bookmarks dropdown needs once its session ends: its
// title, folder and last activity, following the live session and saved when it ends, so an ended one can be listed and resumed.
test('a bookmark keeps its session\'s title, folder and last activity after it ends, outlasts a restart, and can be resumed', async t => {
  let home;
  const base = await serve(t, {}, h => home = h);
  const A = UUID(7), B = UUID(8);
  for (const [id, cwd] of [[A, '/w/7'], [B, '/w/8']]) await post(base, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd, prompt: 'go' });
  const marks = async () => (await snapshot(base)).settings.bookmarks;
  const mark = async ids => (await post(base, '/settings', { bookmarks: ids })).status;
  assert.strictEqual(await mark([A]), 204);
  const first = (await marks())[0];
  assert.deepStrictEqual([first.id, first.cwd, typeof first.last], [A, '/w/7', 'number'], 'from the live session');
  assert.strictEqual(await mark([A, 'nobody', 3]), 204, 'an unknown session, or an id that isn\'t a string, is dropped, not refused');
  assert.deepStrictEqual((await marks()).map(b => b.id), [A], 'so the settings event puts the window that sent it right');
  assert.strictEqual(await mark({ id: A }), 400, 'bookmarks that aren\'t a list are refused');
  await wait(20);
  await post(base, '/event', { session_id: A, hook_event_name: 'UserPromptSubmit', cwd: '/w/7', prompt: 'more' });
  await until(async () => (await marks())[0].last > first.last, 'its last activity to follow the session');
  await post(base, '/event', { session_id: A, hook_event_name: 'SessionEnd', cwd: '/w/7' });
  await until(async () => !(await snapshot(base)).sessions.some(s => s.id === A), 'A to end');
  const ended = (await marks())[0];
  assert.deepStrictEqual([ended.id, ended.cwd], [A, '/w/7'], 'kept after it ends');
  assert.strictEqual(await mark([B, A]), 204, 'an ended session already bookmarked stays as more are added');
  assert.notStrictEqual((await post(base, '/resume', { id: A })).status, 404, 'an ended bookmark can be resumed (no osascript here, so it fails past the lookup)');
  await post(base, '/event', { session_id: B, hook_event_name: 'SessionEnd', cwd: '/w/8' });
  await until(async () => !(await snapshot(base)).sessions.some(s => s.id === B), 'B to end');
  assert.strictEqual(await mark([B]), 204);
  assert.strictEqual((await post(base, '/resume', { id: A })).status, 404, 'once removed, it can\'t be resumed');
  assert.strictEqual(await mark([B, A]), 204);
  assert.deepStrictEqual((await marks()).map(b => b.id), [B], 'or come back');
  const file = path.join(home, 'data/settings.json');
  await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).bookmarks?.map(b => b.id).join() === B, 'the last save to land (an earlier one also had B first)');
  const again = await serve(t, { 'data/settings.json': fs.readFileSync(file, 'utf8') });
  assert.deepStrictEqual((await snapshot(again)).settings.bookmarks.map(b => [b.id, b.cwd]), [[B, '/w/8']], 'an ended bookmark outlasts a restart (unlike a pin)');
});

// An ended session shown as a ghost moth (it made a stale PR) can be bookmarked from the ghost's card: the server takes its
// title, folder and last activity from the ghost's owner entry, so the dropdown can list it and resume it.
test('a ghost moth\'s ended session can be bookmarked, with its title, folder and last activity', async t => {
  const G = UUID(9), url = 'https://github.com/o/r/pull/9';
  const cache = { reviews: [], stale: [{ url, label: 'r#9', title: 'Old work', need: 'draft', updatedAt: '2020-01-01T00:00:00Z' }],
    owners: { [url]: { id: G, title: 'Old work', cwd: '/w/9', last: 1700000000000 } }, bySession: {} };
  const base = await serve(t, { 'data/settings.json': JSON.stringify({ github: true }), 'data/github-cache.json': JSON.stringify(cache) });
  await until(() => t.output().includes('Seeded'), 'seeding, which loads the cache, to finish');
  assert.strictEqual((await post(base, '/settings', { bookmarks: [G] })).status, 204);
  assert.deepStrictEqual((await snapshot(base)).settings.bookmarks, [{ id: G, title: 'Old work', cwd: '/w/9', last: 1700000000000 }]);
  assert.notStrictEqual((await post(base, '/resume', { id: G })).status, 404, 'and resumed from the dropdown');
});

// A bookmarked session that ends is saved and sent to every window then, with nothing posted: what it last did, for the
// dropdown to show. Also when it ends before any update has gone out since it was bookmarked.
test('a bookmarked session that ends is sent to every window and saved, with its latest activity', async t => {
  let home;
  const base = await serve(t, {}, h => home = h);
  await until(() => t.output().includes('Seeded'), 'seeding to finish'); // it sends settings once it has
  const A = UUID(5), B = UUID(6), file = path.join(home, 'data/settings.json');
  const sent = []; // every settings event, and every session list, as the window gets them
  let lists = [];
  const req = http.get(base + '/events', res => {
    let text = '';
    res.on('data', chunk => {
      text += chunk;
      const blocks = text.split('\n\n'); text = blocks.pop();
      for (const block of blocks) {
        const event = block.match(/^event: (.+)$/m)?.[1], data = block.match(/^data: (.*)$/m)?.[1];
        if (event === 'settings') sent.push(JSON.parse(data).bookmarks);
        if (!event && data) lists.push(JSON.parse(data));
      }
    });
  });
  t.after(() => req.destroy());
  const live = id => until(() => lists.at(-1)?.some(s => s.id === id), `${id} to go out`);
  const gone = id => until(() => lists.length && !lists.at(-1).some(s => s.id === id), `${id} to end`);
  const event = (id, name) => post(base, '/event', { session_id: id, hook_event_name: name, cwd: '/w', prompt: 'go' });
  // ended straight after it was bookmarked, before any update went out
  await event(A, 'UserPromptSubmit'); await live(A);
  await until(() => sent.length, 'the opening settings');
  const before = sent.length;
  assert.strictEqual((await post(base, '/settings', { bookmarks: [A] })).status, 204);
  await event(A, 'SessionEnd'); await gone(A);
  await until(() => sent.length >= before + 2, 'the ended bookmark to be sent, after the settings the post sent');
  // ended after more activity: the latest of it is saved
  await event(B, 'UserPromptSubmit'); await live(B);
  assert.strictEqual((await post(base, '/settings', { bookmarks: [B, A] })).status, 204);
  const first = sent.at(-1)[0].last;
  await wait(20);
  await event(B, 'UserPromptSubmit');
  await until(() => lists.at(-1)?.find(s => s.id === B)?.last > first, 'B to do more');
  const latest = lists.at(-1).find(s => s.id === B).last, count = sent.length;
  await event(B, 'SessionEnd'); await gone(B);
  await until(() => sent.length > count, 'the ended bookmark to be sent');
  assert.strictEqual(sent.at(-1)[0].last, latest, 'with its latest activity');
  await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).bookmarks[0].last === latest, 'and saved');
});

// A snooze lasts until it's woken: a restart doesn't end it (the second server starts from the settings.json the first one
// saved, and finds the same session on disk), and neither does new activity.
test('a snooze survives a restart and new activity', async t => {
  const id = UUID(4), files = transcript(id, [user('Look'), answer('The glow sits a little higher on the paper than before.'), turnEnd]);
  const session = async base => (await snapshot(base)).sessions.find(s => s.id === id);
  let home;
  const first = await serve(t, files, h => home = h);
  await until(async () => (await session(first))?.state === 'waiting', 'the transcript to be seeded as waiting');
  assert.strictEqual((await post(first, '/snooze', { id, snoozed: true })).status, 204);
  const saved = await until(() => { const s = fs.readFileSync(path.join(home, 'data/settings.json'), 'utf8'); return JSON.parse(s).snoozed?.length && s; }, 'the snooze to be saved');
  let home2;
  const second = await serve(t, { ...files, 'data/settings.json': saved }, h => home2 = h);
  const back = await until(() => session(second), 'the transcript to be seeded again');
  assert.deepStrictEqual([back.state, back.snoozed], ['waiting', true], 'still snoozed after the restart');
  await post(second, '/event', { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  await until(async () => (await session(second)).state === 'working', 'the new activity to land');
  assert.strictEqual((await session(second)).snoozed, true, 'still snoozed after new activity');
  await post(second, '/snooze', { id, snoozed: false });
  await until(() => JSON.parse(fs.readFileSync(path.join(home2, 'data/settings.json'), 'utf8')).snoozed?.length === 0, 'the woken session to leave settings.json');
});

// There used to be two snoozes: "snoozed" (live sessions, until they did something new) and "snoozedForGood". An old
// settings.json's ids in either come back snoozed until woken, in the one list.
test('old snooze lists come back as snoozed until woken', async t => {
  let home;
  const base = await serve(t, { 'data/settings.json': JSON.stringify({ snoozed: ['s1'], snoozedForGood: ['s2'] }) }, h => home = h);
  for (const id of ['s1', 's2', 's3']) await post(base, '/event', { session_id: id, hook_event_name: 'Stop', cwd: '/w', last_assistant_message: 'Done.' });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go' });
  const shows = async () => (await snapshot(base)).sessions.map(s => `${s.id} ${s.state}${s.snoozed ? ' snoozed' : ''}`).sort().join();
  await until(async () => await shows() === 's1 working snoozed,s2 waiting snoozed,s3 waiting', 'both old lists to come back snoozed');
  await post(base, '/snooze', { id: 's3', snoozed: true });
  const saved = await until(() => { const s = JSON.parse(fs.readFileSync(path.join(home, 'data/settings.json'), 'utf8')); return s.snoozed?.includes('s3') && s; }, 'the snooze to be saved');
  assert.deepStrictEqual([saved.snoozed.sort(), saved.snoozedForGood], [['s1', 's2', 's3'], undefined]);
});

// The harness (also the preview's server) must not reach the real firefly on this Mac. Listen on its default address if
// we can; if the real one holds it, its connection would be logged instead.
test('the test server does not connect to the default firefly stream', async t => {
  let hits = 0;
  const trap = http.createServer((req, res) => { hits++; res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': hello\n\n'); });
  const ours = await new Promise(r => trap.once('error', () => r(false)).listen(8788, '127.0.0.1', () => r(true)));
  t.after(() => { trap.closeAllConnections(); trap.close(); });
  await serve(t);
  await wait(2500);
  assert.strictEqual(hits, 0, 'nothing connected to the default stream');
  assert.deepStrictEqual(lines(t, /firefly/), []);
  if (!ours) t.diagnostic('8788 was taken (the real firefly?), so only the log was checked');
});

// Two Claude config folders (a personal ~/.claude and a work ~/.claude-work) show in one lantern. Where the work one's
// projects are a symlink into the personal one, a session is still counted once.
const ids = async base => (await snapshot(base)).sessions.map(s => s.id).sort();
test('sessions from a second config folder, ~/.claude-work, show beside the first', async t => {
  const work = transcript(UUID(2), [user('Work thing')]);
  const base = await serve(t, {
    ...transcript(UUID(1), [user('Personal thing')]),
    ...Object.fromEntries(Object.entries(work).map(([f, text]) => [f.replace('.claude/', '.claude-work/'), text])),
  });
  await until(async () => (await ids(base)).length === 2, 'both folders to be seeded');
  assert.deepStrictEqual(await ids(base), [UUID(1), UUID(2)]);
});
test('sessions from ~/.claude-personal show beside the first', async t => {
  const personal = transcript(UUID(2), [user('Personal thing')]);
  const base = await serve(t, {
    ...transcript(UUID(1), [user('Work thing')]),
    ...Object.fromEntries(Object.entries(personal).map(([f, text]) => [f.replace('.claude/', '.claude-personal/'), text])),
  });
  await until(async () => (await ids(base)).length === 2, 'both folders to be seeded');
  assert.deepStrictEqual(await ids(base), [UUID(1), UUID(2)]);
});
test('LANTERN_CLAUDE_DIRS adds more config folders, and one that is not there is skipped', async t => {
  const extra = path.join(fs.mkdtempSync(path.join(tmp, 'extra-')), 'cfg');
  fs.mkdirSync(path.join(extra, 'projects/-work-2'), { recursive: true });
  fs.writeFileSync(path.join(extra, 'projects/-work-2', UUID(2) + '.jsonl'), jsonl([user('Elsewhere')]));
  const base = await serve(t, transcript(UUID(1), [user('Personal thing')]), () => {}, { LANTERN_CLAUDE_DIRS: path.join(tmp, 'nowhere') + ':' + extra });
  await until(async () => (await ids(base)).length === 2, 'both folders to be seeded');
  assert.deepStrictEqual(await ids(base), [UUID(1), UUID(2)]);
});
test('a config folder whose projects and sessions are symlinks into the first is read once', async t => {
  const id = UUID(1);
  const base = await serve(t, transcript(id, [user('Personal thing')]), home => {
    fs.mkdirSync(path.join(home, '.claude-work'));
    for (const d of ['projects', 'sessions']) {
      fs.mkdirSync(path.join(home, '.claude', d), { recursive: true });
      fs.symlinkSync(path.join(home, '.claude', d), path.join(home, '.claude-work', d));
    }
  }, {});
  await until(async () => (await ids(base)).length === 1, 'the session to be seeded');
  assert.deepStrictEqual(await ids(base), [id]);
  assert.match(t.output(), /of prose from 1 recent transcript\(s\)/);
});
test('with the same session in both folders (a frozen copy in ~/.claude, the live one in ~/.claude-work), the newest copy wins', async t => {
  const id = UUID(1), rel = `projects/-work-1/${id}.jsonl`;
  const base = await serve(t, {
    ['.claude/' + rel]: jsonl([user('Stale copy')]),
    ['.claude-work/' + rel]: jsonl([user('Live copy')]),
  }, home => { const old = new Date(Date.now() - 600e3); fs.utimesSync(path.join(home, '.claude', rel), old, old); });
  await until(async () => (await ids(base)).length === 1, 'the session to be seeded');
  const [s] = (await snapshot(base)).sessions;
  assert.ok(Date.now() - s.last < 60e3, `last ${s.last}`);
});
test('a hook whose transcript is under ~/.claude-work finds its project when that folder\'s projects link into ~/.claude', async t => {
  let home;
  const base = await serve(t, {}, h => {
    home = h;
    fs.mkdirSync(path.join(h, '.claude/projects'), { recursive: true });
    fs.mkdirSync(path.join(h, '.claude-work'));
    fs.symlinkSync(path.join(h, '.claude/projects'), path.join(h, '.claude-work/projects'));
  });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/w', prompt: 'go', transcript_path: path.join(home, '.claude-work/projects/-w/s1.jsonl') });
  assert.deepStrictEqual((await snapshot(base)).sessions.map(x => [x.id, x.project]), [['s1', '-w']]);
});

// GitHub App user tokens last 8 hours, so on a 401 the account trades its refresh token for a new pair instead of asking to
// reconnect. A stand-in GitHub answers /graphql only for tokens it has granted (a good answer takes a moment, so a test can
// look before it lands), and /login/oauth/access_token for the refresh tokens in `grants` (refresh token -> [access token, next
// refresh token]), each good once, as GitHub rotates them. `gate` holds every /graphql answer until it's released. A stand-in
// `security` keeps the Keychain item in a file, so these tests never touch the real Keychain.
async function githubStub(t, grants) {
  const live = new Set(), seen = { bearers: [], refreshes: [] };
  let release, gate = new Promise(r => release = r);
  release();
  const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      const reply = (status, json, after = 0) => setTimeout(() => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); }, after);
      if (req.url === '/graphql') {
        const bearer = req.headers.authorization.replace('Bearer ', '');
        seen.bearers.push(bearer);
        await gate;
        return live.has(bearer) ? reply(200, { data: { reviews: { nodes: [] }, mine: { nodes: [] }, closed: { nodes: [] } } }, 500) : reply(401, { message: 'Bad credentials' });
      }
      const sent = JSON.parse(body);
      assert.deepStrictEqual([sent.grant_type, sent.client_id], ['refresh_token', 'Iv23liGsGuBVmd5HoOSn']);
      seen.refreshes.push(sent.refresh_token);
      const grant = grants[sent.refresh_token];
      delete grants[sent.refresh_token];
      if (!grant) return reply(200, { error: 'bad_refresh_token' }, 800); // late, so a Lantern that lost a race has seen the winner's save
      live.add(grant[0]);
      reply(200, { access_token: grant[0], refresh_token: grant[1], expires_in: 28800, refresh_token_expires_in: 15811200 }, 200);
    });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  t.after(() => stub.close());
  return { url: `http://127.0.0.1:${stub.address().port}`, seen, live, hold: () => { gate = new Promise(r => release = r); }, release: () => release() };
}
function keychain(item) {
  const dir = fs.mkdtempSync(path.join(tmp, 'kc-')), security = path.join(dir, 'security');
  fs.writeFileSync(path.join(dir, 'octo'), item);
  fs.writeFileSync(security, `#!/bin/sh\ncmd=$1; shift\nwhile [ $# -gt 0 ]; do case $1 in -a) a=$2; shift;; -w) [ "$cmd" = add-generic-password ] && { w=$2; shift; };; -s|-l) shift;; esac; shift; done\n` +
    `if [ "$cmd" = add-generic-password ]; then printf %s "$w" > '${dir}/'"$a"; else /bin/cat '${dir}/'"$a"; fi\n`, { mode: 0o755 });
  return { security, stored: () => JSON.parse(fs.readFileSync(path.join(dir, 'octo'), 'utf8')), save: text => fs.writeFileSync(path.join(dir, 'octo'), text) };
}
async function githubServer(t, stub, kc) {
  const base = await serve(t, { 'data/settings.json': '{"githubAccounts":["octo"]}' }, () => {}, { LANTERN_SECURITY: kc.security, LANTERN_GITHUB_WEB: stub.url, LANTERN_GITHUB_API: stub.url });
  const error = () => new Promise((done, fail) => { // the account row's error, off the start of the event stream
    const req = http.get(base + '/events', res => {
      let text = '';
      res.on('data', chunk => {
        text += chunk;
        const block = text.split('\n\n').find(b => b.startsWith('event: github') || b.includes('\nevent: github'));
        if (block) { req.destroy(); done(JSON.parse(block.match(/^data: (.*)$/m)[1]).accounts[0]?.error); }
      });
    });
    req.on('error', e => e.code !== 'ECONNRESET' && fail(e));
  });
  // Asks for another poll and waits until it goes out: that is after the one running has finished and recorded its outcome.
  const polled = async () => { const n = stub.seen.bearers.length; await post(base, '/settings', { github: true }); await until(() => stub.seen.bearers.length > n, 'another poll'); };
  return { base, error, polled };
}
async function githubAccount(t, item, grants) {
  const stub = await githubStub(t, grants), kc = keychain(item);
  return { ...stub, ...kc, ...await githubServer(t, stub, kc), seen: stub.seen };
}

test('a 401 refreshes the GitHub token once, retries and keeps the account connected', async t => {
  const g = await githubAccount(t, JSON.stringify({ token: 'old', refresh: 'r1' }), { r1: ['fresh1', 'r2'] });
  await until(() => g.seen.bearers.includes('fresh1'), 'the retry with the new token');
  await g.polled(); // the poll that retried is done: it must not have said reconnect
  assert.deepStrictEqual(g.seen.bearers.slice(0, 2), ['old', 'fresh1']);
  assert.deepStrictEqual(g.seen.refreshes, ['r1']);
  assert.strictEqual(await g.error(), '');
});

test('the rotated GitHub refresh token is saved and used for the next refresh', async t => {
  const g = await githubAccount(t, JSON.stringify({ token: 'old', refresh: 'r1' }), { r1: ['fresh1', 'r2'], r2: ['fresh2', 'r3'] });
  await until(() => g.seen.bearers.includes('fresh1'), 'the first refresh');
  assert.strictEqual(g.stored().refresh, 'r2', 'the Keychain holds the new refresh token');
  g.live.delete('fresh1'); // the token runs out again
  await post(g.base, '/settings', { github: true });
  await until(() => g.seen.bearers.includes('fresh2'), 'the second refresh');
  assert.deepStrictEqual(g.seen.refreshes, ['r1', 'r2'], 'the second refresh used the rotated token, not the first');
  assert.deepStrictEqual([g.stored().token, g.stored().refresh], ['fresh2', 'r3']);
});

test('a GitHub refresh that fails, or a token with no refresh token, marks the account to reconnect', async t => {
  const dead = await githubAccount(t, JSON.stringify({ token: 'old', refresh: 'gone' }), {});
  await until(async () => (await dead.error()) === 'expired', 'the dead refresh token to say reconnect');
  assert.deepStrictEqual(dead.seen.refreshes, ['gone']);
  const bare = await githubAccount(t, 'old', { r1: ['fresh1', 'r2'] }); // saved before refresh tokens were kept
  await until(async () => (await bare.error()) === 'expired', 'a bare token to say reconnect');
  assert.deepStrictEqual(bare.seen.refreshes, []);
  assert.strictEqual(bare.seen.bearers[0], 'old', 'the saved token itself was sent');
});

// `npm run preview` runs a second Lantern on the same Keychain item. Both get the 401 together and both trade r1; GitHub
// honours one, so the other must take the pair the winner saved instead of showing reconnect.
test('two Lanterns sharing a GitHub Keychain item both stay connected when one rotates the refresh token', async t => {
  const stub = await githubStub(t, { r1: ['fresh1', 'r2'] }), kc = keychain(JSON.stringify({ token: 'old', refresh: 'r1' }));
  stub.hold(); // both sit on their first answer until both are asking
  const a = await githubServer(t, stub, kc), b = await githubServer(t, stub, kc);
  await until(() => stub.seen.bearers.length >= 2, 'both Lanterns to ask');
  stub.release();
  await until(() => stub.seen.refreshes.length === 2 && stub.seen.bearers.filter(x => x === 'fresh1').length === 2, 'both to refresh and retry');
  await a.polled(); await b.polled();
  assert.deepStrictEqual([await a.error(), await b.error()], ['', ''], 'neither says reconnect');
  assert.strictEqual(kc.stored().refresh, 'r2');
});

// The same race, one step at a time. Another Lantern rotated the pair before ours asked GitHub for anything...
test('a GitHub 401 takes the newer pair another Lantern saved instead of refreshing', async t => {
  const stub = await githubStub(t, {}), kc = keychain(JSON.stringify({ token: 'old', refresh: 'r1' }));
  stub.hold();
  const g = await githubServer(t, stub, kc);
  await until(() => stub.seen.bearers.length, 'the first ask');
  stub.live.add('fresh1'); kc.save(JSON.stringify({ token: 'fresh1', refresh: 'r2' })); // the other Lantern
  stub.release();
  await until(() => stub.seen.bearers.includes('fresh1'), 'the retry with the saved token');
  await g.polled();
  assert.deepStrictEqual(stub.seen.refreshes, [], 'GitHub was not asked');
  assert.strictEqual(await g.error(), '');
});
// ...or while ours was asking, so GitHub refuses the refresh token it already rotated for the other one.
test('a refused GitHub refresh token is not reconnect when another Lantern saved a newer pair meanwhile', async t => {
  const stub = await githubStub(t, {}), kc = keychain(JSON.stringify({ token: 'old', refresh: 'r1' }));
  const g = await githubServer(t, stub, kc);
  await until(() => stub.seen.refreshes.length, 'the refresh');
  stub.live.add('fresh1'); kc.save(JSON.stringify({ token: 'fresh1', refresh: 'r2' })); // the refusal is on its way
  await until(() => stub.seen.bearers.includes('fresh1'), 'the retry with the saved token');
  assert.strictEqual(await g.error(), '', 'the same poll retried, so it never said reconnect'); // its answer is still on its way
  assert.deepStrictEqual(stub.seen.refreshes, ['r1']);
});

// Dace's PR-watch session (Oct 22, 7fd92067): a turn ended while its own background shell (bk0eb85kg, launched with
// run_in_background) still ran, then Lantern restarted. Seeding only counted agents, so it came back landed instead of paused
// on the shell. The launch is a tool result with toolUseResult.backgroundTaskId (a Monitor's is taskId); it ends with a
// task-notification carrying a <status> (a Monitor's event notices have none) or a TaskStop. bk0eb85kg was itself a
// `lantern-pr watch`, which since Oct 30 isn't open work (prWatch), so that session now seeds as a finished turn; `running`
// stands for any other shell.
test('a seeded session waiting on its own background shell is paused, not landed (the PR-watch restart)', async t => {
  const at = minutes => new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const launch = (task, minutes, key = 'backgroundTaskId') => ({ type: 'user', cwd: '/work', timestamp: at(minutes), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: `Command running in background with ID: ${task}.` }] }, toolUseResult: { stdout: '', interrupted: false, [key]: task } });
  const notice = (task, inner) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at(1), content: `<task-notification>\n<task-id>${task}</task-id>\n${inner}\n</task-notification>` });
  const watching = (...extra) => [user('watch the PR'), ...extra, answer('Watching CI, I will pick it up when it finishes.'), turnEnd];
  const cases = {
    running: watching(launch('bk0eb85kg', 5)),
    completed: watching(launch('bk0eb85kg', 5), notice('bk0eb85kg', '<status>completed</status>')),
    stopped: watching(launch('bk0eb85kg', 5), { type: 'user', cwd: '/work', toolUseResult: { message: 'Successfully stopped task: bk0eb85kg (gh pr checks)', task_id: 'bk0eb85kg' } }),
    old: watching(launch('bk0eb85kg', 31)),
    monitor: watching(launch('bmon', 5, 'taskId'), notice('bmon', '<summary>Monitor event: "CI"</summary>\n<event>unit|success</event>')),
    // a `firefly watch` (or its old name, `lantern-pr watch`, which old transcripts keep) isn't open work, fresh or not: the launch answers the Bash call that ran it
    prWatch: watching({ type: 'assistant', cwd: '/work', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: '~/.local/bin/lantern-pr watch --owner x', run_in_background: true } }] } }, launch('bw1', 5)),
    fireflyWatch: watching({ type: 'assistant', cwd: '/work', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: '~/.local/bin/firefly watch --owner x', run_in_background: true } }] } }, launch('bw1', 5)),
  };
  const names = Object.keys(cases);
  const base = await serve(t, Object.assign({}, ...names.map((n, i) => transcript(UUID(i), cases[n]))));
  const sessions = await until(async () => { const s = (await snapshot(base)).sessions; return s.length === names.length && s; }, 'every transcript to be seeded');
  assert.deepStrictEqual(Object.fromEntries(names.map((n, i) => [n, sessions.find(s => s.id === UUID(i)).state])),
    { running: 'paused', completed: 'waiting', stopped: 'waiting', old: 'waiting', monitor: 'paused', prWatch: 'waiting', fireflyWatch: 'waiting' }); // old: open but past TASK_FRESH_MS, so it's a finished turn
  assert.strictEqual(sessions.find(s => s.id === UUID(0)).note, 'Waiting on 1 background task');
});

// A Monitor's launch result carries taskId, not backgroundTaskId, so a Stop listing a session's own Monitor found no start
// line and dropped it: the session landed instead of pausing on its watch.
test('Stop counts a Monitor the session started (its launch carries taskId)', async t => {
  const id = UUID(0), file = `.claude/projects/-work/${id}.jsonl`, started = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  let home;
  const base = await serve(t, { [file]: jsonl([user('watch CI'), { type: 'user', cwd: '/work', timestamp: started, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Monitor started (task bmon1)' }] }, toolUseResult: { taskId: 'bmon1', timeoutMs: 1800000, persistent: false } }]) }, h => home = h);
  const hook = (hook_event_name, more = {}) => post(base, '/event', { session_id: id, hook_event_name, cwd: '/work', transcript_path: path.join(home, file), ...more });
  await hook('UserPromptSubmit', { prompt: 'watch CI' });
  await hook('Stop', { last_assistant_message: 'Watching.', background_tasks: [{ id: 'bmon1', type: 'monitor', status: 'running', description: 'CI results' }] });
  const s = (await snapshot(base)).sessions.find(x => x.id === id);
  assert.deepStrictEqual({ state: s.state, note: s.note, tasks: s.tasks }, { state: 'paused', note: 'Waiting on 1 background task', tasks: ['CI results'] });
});

// A page on a domain that rebinds to 127.0.0.1 is same-origin with the server, so it could read the sessions and press every
// button. Only requests addressed to the server's own loopback host and port are answered.
const sendAs = (base, host, url, { method = 'GET', headers = {}, body } = {}) => new Promise((done, fail) => {
  const { hostname, port } = new URL(base);
  const req = http.request({ hostname, port, path: url, method, headers: { ...headers, host } }, res => { res.resume(); res.destroy(); done(res.statusCode); }); // /events never ends
  req.on('error', fail).end(body);
});

test('a request addressed to any host but the server\'s own loopback address is refused', async t => {
  const base = await serve(t), port = new URL(base).port;
  const snooze = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
  for (const host of ['evil.example:' + port, 'evil.example', '127.0.0.1', '127.0.0.1:1', 'localhost.evil.example:' + port]) {
    assert.strictEqual(await sendAs(base, host, '/events'), 403, `/events as ${host}`);
    assert.strictEqual(await sendAs(base, host, '/snooze', snooze), 403, `/snooze as ${host}`);
  }
  for (const host of ['127.0.0.1:' + port, 'localhost:' + port, 'LOCALHOST:' + port]) {
    assert.strictEqual(await sendAs(base, host, '/events'), 200, `/events as ${host}`);
    assert.notStrictEqual(await sendAs(base, host, '/snooze', snooze), 403, `/snooze as ${host}`);
  }
});

// A text/plain POST is one any web page can send without a preflight, so /event only takes JSON, as the hooks send it.
test('/event takes only JSON, so a cross-site page can\'t forge sessions', async t => {
  const base = await serve(t), event = id => JSON.stringify({ session_id: id, hook_event_name: 'Stop', cwd: '/work', last_assistant_message: 'Done.' });
  const send = (id, type) => fetch(base + '/event', { method: 'POST', headers: type ? { 'Content-Type': type } : {}, body: type ? event(id) : Buffer.from(event(id)) }); // a Buffer body has no content type of its own
  assert.strictEqual((await send(UUID(1), 'text/plain')).status, 415);
  assert.strictEqual((await send(UUID(2))).status, 415);
  assert.strictEqual((await send(UUID(3), 'application/json')).status, 200);
  await until(async () => (await snapshot(base)).sessions.some(x => x.id === UUID(3)), 'the JSON event to land');
  assert.deepStrictEqual((await snapshot(base)).sessions.map(x => x.id), [UUID(3)]);
});

// A VS Code session's cwd is event data. Only a folder that exists reaches `open`; a URL or an option never does.
test('focusing a VS Code session opens its folder only when the cwd is an existing directory', async t => {
  let home;
  const base = await serve(t, { 'no-bin/open': '#!/bin/sh\necho "$@" >> "$HOME/open.log"\n' }, h => {
    home = h;
    fs.chmodSync(path.join(home, 'no-bin/open'), 0o755);
    fs.mkdirSync(path.join(home, 'project'));
    fs.writeFileSync(path.join(home, 'file.txt'), '');
  });
  const log = () => fs.existsSync(path.join(home, 'open.log')) ? fs.readFileSync(path.join(home, 'open.log'), 'utf8') : '';
  const focus = async (n, cwd) => {
    await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(process.pid), 'x-term-program': 'vscode', 'x-term-app': 'com.example.code' },
      body: JSON.stringify({ session_id: UUID(n), hook_event_name: 'Stop', cwd, last_assistant_message: 'Done.' }) });
    await until(async () => (await snapshot(base)).sessions.find(x => x.id === UUID(n) && x.cwd === cwd), `session ${n} to land`);
    await post(base, '/focus', { id: UUID(n) });
  };
  const good = path.join(home, 'project');
  await focus(1, good);
  assert.ok(log().includes(`-b com.example.code ${good}`), `the real folder is opened: ${log()}`);
  const before = log();
  for (const [n, cwd] of [[2, 'ssh://evil.example/x'], [3, '-a/Applications/Calculator.app'], [4, path.join(home, 'file.txt')], [5, '/no/such/folder'], [6, 'test/fixtures']]) {
    await focus(n, cwd);
    assert.ok(!log().slice(before.length).split('\n').includes(`-b com.example.code ${cwd}`), `${cwd} reached open: ${log()}`); // a relative folder exists from the server's own working directory
  }
});

// VS Code and Hyper know a terminal by the shell they started: the session's ancestor just below the app. That pid, and nothing
// else, goes to Lantern's VS Code extension (in a link) or Hyper plugin (on its socket), and only when the companion is there.
// The test server hands activation to its output, so nothing here pulls focus.
test('focusing a VS Code or Hyper session hands its shell\'s pid to the companion', async t => {
  // a short HOME: a unix socket's path has to fit in 104 bytes
  const short = fs.mkdtempSync('/tmp/lantern-'), sock = path.join(short, '.hyper_plugins/local/lantern/focus.sock');
  t.after(() => fs.rmSync(short, { recursive: true, force: true }));
  // claude 900001 runs in shell 900002, which the terminal app started; 900011 is a claude in a VS Code without the extension
  const ps = '#!/bin/sh\ncase "$*" in\n' +
    '"-o ppid=,comm= -p 900001") echo "900002 claude";;\n"-o ppid=,comm= -p 900002") echo "900003 -zsh";;\n' +
    '"-o ppid=,comm= -p 900003") echo "1 /Applications/Term.app/Contents/MacOS/Term";;\nesac\n';
  const base = await serve(t, { 'no-bin/open': '#!/bin/sh\necho "$@" >> "$HOME/open.log"\n', 'no-bin/ps': ps }, h => {
    for (const bin of ['open', 'ps']) fs.chmodSync(path.join(h, 'no-bin', bin), 0o755);
    fs.mkdirSync(path.join(short, 'project'));
  }, { HOME: short, LANTERN_HAND_ACTIVATION: '1' });
  const log = () => fs.existsSync(path.join(short, 'open.log')) ? fs.readFileSync(path.join(short, 'open.log'), 'utf8') : '';
  const focus = async (n, pid, term, app) => {
    await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': pid, 'x-term-program': term, 'x-term-app': app },
      body: JSON.stringify({ session_id: UUID(n), hook_event_name: 'Stop', cwd: path.join(short, 'project'), last_assistant_message: 'Done.' }) });
    await until(async () => (await snapshot(base)).sessions.find(x => x.id === UUID(n)), `session ${n} to land`);
    return (await post(base, '/focus', { id: UUID(n) })).status;
  };
  const link = 'vscode://lantern.focus/focus?pid=';

  await focus(1, '900001', 'vscode', 'com.microsoft.VSCode');
  assert.ok(!log().includes(link), `no link without the extension, or VS Code offers to find it online: ${log()}`);
  fs.mkdirSync(path.join(short, '.vscode/extensions/lantern.focus-0.1.1'), { recursive: true });
  await focus(2, '900001', 'vscode', 'com.microsoft.VSCode');
  assert.deepStrictEqual(log().trim().split('\n').slice(-2), [`-g -b com.microsoft.VSCode ${path.join(short, 'project')}`, `-g ${link}900002`], 'the folder\'s window first, then the link with the shell');
  await focus(3, '900001', 'vscode', 'com.todesktop.cursor'); // a fork: VS Code would get the link
  await focus(4, '1;open -a Calculator', 'vscode', 'com.microsoft.VSCode'); // not a pid: never recorded
  assert.strictEqual(log().split(link).length, 2, `one link only: ${log()}`);

  // Hyper: the plugin's socket gets the shell's pid as one line. Finder stands in for Hyper.app, which CI doesn't have.
  const heard = [];
  assert.strictEqual(await focus(5, '900001', 'Hyper', 'com.apple.finder'), 204, 'with no plugin, Hyper still comes forward');
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  const plugin = net.createServer(c => c.once('data', d => { heard.push(String(d)); c.end(); })).listen(sock);
  t.after(() => plugin.close());
  await new Promise(r => plugin.once('listening', r));
  assert.strictEqual(await focus(6, '900001', 'Hyper', 'com.apple.finder'), 204);
  await focus(7, 'x', 'Hyper', 'com.apple.finder');
  assert.deepStrictEqual(heard, ['900002\n'], 'the shell\'s pid, and nothing else, reaches the plugin');
  assert.match(t.output(), /^activate \/.*\/Finder\.app$/m);
});

// Rex is driven through its CLI (stubbed here, logging what it's asked). A click shows the session's pane: its session and tab
// in the Rex app, the pane focused in the tab; a seeded session's pane comes from its process's environment. Resuming types
// the command into a new Rex session's shell, so the shell's own setup applies. The test server hands activation to its
// output, so nothing here pulls focus.
test('with the Rex app open, a click shows the session\'s Rex pane and a resume opens in a new Rex session', async t => {
  const rex = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/rex.log"\ncase "$*" in\n' +
    '*"client ls"*) echo \'{"clients":[{"client_id":"client:cli","info":{"kind":"cli"}},{"client_id":"client:app","info":{"kind":"app"}}]}\';;\n' +
    '*"block inspect"*) echo \'{"session_id":"session:s1","block":{"window_id":"window:w1"}}\';;\n' +
    '*" new "*) echo \'{"session_id":"session:s2","initial_windows":[{"block_ids":["block:b2"]}]}\';;\nesac\n';
  const block = 'block:00000001-0000-7000-8000-00000000000a', seeded = 'block:00000002-0000-7000-8000-00000000000a';
  const ps = `#!/bin/sh\n[ "$*" = "-E -p 900001 -o command=" ] && echo "claude TERM=xterm REX_BLOCK=${seeded} HOME=/x"\nexit 0\n`;
  let home;
  const base = await serve(t, { 'no-bin/rex': rex, 'no-bin/ps': ps }, h => {
    home = h;
    for (const bin of ['rex', 'ps']) fs.chmodSync(path.join(h, 'no-bin', bin), 0o755);
  }, { LANTERN_HAND_ACTIVATION: '1', LANTERN_REX_APP: 'com.apple.finder' }); // Finder stands in for Rex.app, which CI doesn't have
  const log = () => fs.existsSync(path.join(home, 'rex.log')) ? fs.readFileSync(path.join(home, 'rex.log'), 'utf8') : '';
  const hook = (id, headers, ev = 'Stop') => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ session_id: id, hook_event_name: ev, cwd: '/w/it\'s', last_assistant_message: 'Done.' }) });

  await hook(UUID(1), { 'x-rex-block': block, 'x-term-program': 'rex' });
  await until(async () => (await snapshot(base)).sessions.some(x => x.id === UUID(1)), 'the Rex session to land');
  assert.strictEqual((await post(base, '/focus', { id: UUID(1) })).status, 204);
  assert.deepStrictEqual(log().trim().split('\n'), ['--autostart=false client ls --json', `--autostart=false block inspect ${block} --json`,
    `--autostart=false focus ${block} -s session:s1`, '--autostart=false -C client:app do session.select session_id=session:s1 window_id=window:w1']);

  // a session that says nothing of its terminal (as a seeded one): its pid's environment names the pane
  await hook(UUID(2), { 'x-claude-pid': '900001' });
  await until(async () => (await snapshot(base)).sessions.some(x => x.id === UUID(2)), 'the quiet session to land');
  fs.rmSync(path.join(home, 'rex.log'));
  assert.strictEqual((await post(base, '/focus', { id: UUID(2) })).status, 204);
  assert.ok(log().includes(`focus ${seeded} -s session:s1`), `the pane from its environment is focused: ${log()}`);

  // bookmark it, end it, resume it: `claude --resume` in its folder, typed into the new session's shell
  assert.strictEqual((await post(base, '/settings', { bookmarks: [UUID(1)] })).status, 204);
  await hook(UUID(1), {}, 'SessionEnd');
  await until(async () => !(await snapshot(base)).sessions.some(x => x.id === UUID(1)), 'the session to end');
  fs.rmSync(path.join(home, 'rex.log'));
  assert.strictEqual((await post(base, '/resume', { id: UUID(1) })).status, 204);
  assert.deepStrictEqual(log().split('\n').slice(1), ['--autostart=false new it\'s --json',
    `--autostart=false send -s session:s2 -b block:b2 cd '/w/it'\\''s' && claude --resume ${UUID(1)}`, '',
    '--autostart=false -C client:app do session.select session_id=session:s2', '']);
  assert.match(t.output(), /^activate \/.*\/Finder\.app$/m, 'Rex comes forward');
});

// Tailscale serve proxies the tailnet name to the server and passes the visitor's Host on, with no port or :443. That name is
// asked of the Tailscale CLI (stubbed here) when a Host doesn't match, and no more than once in a while.
test('this Mac\'s own tailnet name is let in, found at runtime, and a flood of foreign Hosts asks Tailscale only once', async t => {
  const stub = path.join(tmp, 'tailscale-stub'), calls = path.join(tmp, 'tailscale-calls');
  fs.writeFileSync(stub, `#!/bin/sh\necho x >> "${calls}"\necho '{"Self":{"DNSName":"Mac-1.tail1234.ts.net."}}'\n`, { mode: 0o755 });
  const base = await serve(t, {}, () => {}, { LANTERN_TAILSCALE: stub });
  const asked = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').length - 1 : 0;
  assert.strictEqual(asked(), 0, 'nothing is asked at startup');
  for (const host of ['mac-1.tail1234.ts.net', 'mac-1.tail1234.ts.net:443', 'MAC-1.tail1234.ts.net']) assert.strictEqual(await sendAs(base, host, '/stats'), 200, host);
  for (let i = 0; i < 20; i++) for (const host of ['evil.example', 'other.tail1234.ts.net', 'mac-1.tail1234.ts.net:7717', 'xmac-1.tail1234.ts.net']) assert.strictEqual(await sendAs(base, host, '/events'), 403, host);
  assert.strictEqual(asked(), 1, 'Tailscale was asked once, not per request');
});

test('without Tailscale answering, only the loopback address is let in', async t => {
  const stub = path.join(tmp, 'tailscale-down');
  fs.writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const base = await serve(t, {}, () => {}, { LANTERN_TAILSCALE: stub });
  assert.strictEqual(await sendAs(base, 'mac-1.tail1234.ts.net', '/stats'), 403);
  assert.strictEqual(await sendAs(base, new URL(base).host, '/stats'), 200);
});

// The now playing helper (app/helper/NowPlayingHelper.swift) is a library /usr/bin/perl loads; a fake one stands in here.
const fakeHelper = () => {
  const lib = path.join(tmp, 'now-playing-fake.dylib');
  if (!fs.existsSync(lib)) execFileSync('swiftc', ['-parse-as-library', '-emit-library', '-o', lib, 'test/server/now-playing-fake.swift'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  return lib;
};
// The page's now playing events, as they arrive: [event, data] pairs.
const nowPlayingEvents = (t, base) => {
  const events = [];
  const req = http.get(base + '/events', res => {
    let text = '';
    res.on('data', chunk => {
      text += chunk;
      const blocks = text.split('\n\n');
      text = blocks.pop();
      for (const block of blocks) {
        const event = block.match(/^event: (.+)$/m)?.[1];
        if (event?.startsWith('nowPlaying')) events.push([event, block.match(/^data: (.*)$/m)?.[1]]);
      }
    });
  });
  req.on('error', () => {});
  t.after(() => req.destroy());
  return events;
};

test('now playing: the helper\'s item and cover reach the page once each, and the widget\'s buttons reach the helper', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_NOW_PLAYING: fakeHelper() });
  const events = nowPlayingEvents(t, base);
  const items = () => events.filter(e => e[0] === 'nowPlaying').map(e => JSON.parse(e[1]));
  await until(() => items().at(-1)?.playing === true, 'the item to arrive');
  assert.strictEqual((await post(base, '/now-playing', { command: 'toggle' })).status, 204);
  await until(() => items().at(-1)?.playing === false, 'the toggle to reach the helper and come back');
  assert.deepStrictEqual(items().filter(Boolean).map(i => i.playing), [true, false], 'each change goes out once');
  assert.deepStrictEqual(events.filter(e => e[0] === 'nowPlayingArt').map(e => JSON.parse(e[1])).filter(Boolean), ['data:image/png;base64,AAAA'], 'the cover goes out once, not again with a pause');
  assert.strictEqual((await post(base, '/now-playing', { command: 'rm -rf' })).status, 400);
});

// "open" brings the playing app to the front by its bundle id. Nothing here may pull focus, so these are the cases that find no app.
test('now playing: open fails when the helper gives no app, or one this Mac does not have', async t => {
  for (const bundle of ['', 'com.lantern.no-such-app']) {
    const base = await serve(t, {}, () => {}, { LANTERN_NOW_PLAYING: fakeHelper(), FAKE_BUNDLE: bundle });
    const events = nowPlayingEvents(t, base);
    await until(() => events.some(e => e[0] === 'nowPlaying' && JSON.parse(e[1])?.bundle === bundle), 'the item to arrive');
    assert.strictEqual((await post(base, '/now-playing', { command: 'open' })).status, 404, `bundle "${bundle}"`);
  }
});

// The app's server is a background process, which macOS won't let bring another app forward, so it asks the window to with
// an `activate <app path>` line on its output (bringForward in Terminals.swift). The test server does the same with
// LANTERN_HAND_ACTIVATION, so this finds a real app (Finder) and pulls no focus.
test('now playing: open in the app\'s server asks the window to bring the playing app forward', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_NOW_PLAYING: fakeHelper(), FAKE_BUNDLE: 'com.apple.finder', LANTERN_HAND_ACTIVATION: '1' });
  const events = nowPlayingEvents(t, base);
  await until(() => events.some(e => e[0] === 'nowPlaying' && JSON.parse(e[1])?.bundle === 'com.apple.finder'), 'the item to arrive');
  assert.strictEqual((await post(base, '/now-playing', { command: 'open' })).status, 204);
  await until(() => /^activate \/.*\/Finder\.app$/m.test(t.output()), 'the activate line');
});

// Nothing ignores SIGPIPE in the server, so a write to a helper that stopped reading must fail, not kill it.
test('now playing: a button pressed while the helper has stopped listening fails, and the server lives on', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_NOW_PLAYING: fakeHelper(), FAKE_NOW_PLAYING: 'deaf' });
  const events = nowPlayingEvents(t, base);
  await until(() => events.some(e => e[0] === 'nowPlaying' && e[1] !== 'null'), 'the helper to be up');
  const r = await post(base, '/now-playing', { command: 'toggle' }).catch(e => e);
  assert.strictEqual(r.status, 404, `the press fails: ${r}`);
  assert.strictEqual((await fetch(base + '/stats').catch(e => e)).status, 200, 'and the server still answers');
});

test('now playing: a helper that can\'t start is tried again after a growing pause, not every time at once', async t => {
  await serve(t, {}, () => {}, { LANTERN_NOW_PLAYING: fakeHelper(), FAKE_NOW_PLAYING: 'fail' });
  const tries = await until(() => { const m = [...t.output().matchAll(/trying again in (\d+) s/g)].map(x => +x[1]); return m.length >= 3 && m; }, 'three tries');
  assert.deepStrictEqual(tries.slice(0, 3), [1, 2, 4]);
});

// The now playing widget and the review requests can each be switched off in the settings, and cost nothing while off: no helper
// process, no review searches.
test('settings: nowPlaying and reviews take booleans, are saved, and refuse anything else', async t => {
  let home;
  const base = await serve(t, {}, h => home = h);
  assert.strictEqual((await snapshot(base)).settings.nowPlaying, undefined, 'on by default');
  assert.strictEqual((await post(base, '/settings', { nowPlaying: false, reviews: false })).status, 204);
  const { settings } = await snapshot(base);
  assert.deepStrictEqual([settings.nowPlaying, settings.reviews], [false, false]);
  await until(() => JSON.parse(fs.readFileSync(path.join(home, 'data/settings.json'), 'utf8')).reviews === false, 'settings.json to be saved');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'data/settings.json'), 'utf8')).nowPlaying, false);
  for (const bad of [{ nowPlaying: 'no' }, { reviews: 0 }, { reviews: null }]) assert.strictEqual((await post(base, '/settings', bad)).status, 400, JSON.stringify(bad));
  assert.deepStrictEqual([(await snapshot(base)).settings.nowPlaying, (await snapshot(base)).settings.reviews], [false, false], 'unchanged');
});

test('now playing: switched off, the helper is not running; switched on, it is', async t => {
  const lib = path.join(tmp, `now-playing-off-${process.pid}.dylib`); // its own copy, so the process list names this test's helper alone
  fs.copyFileSync(fakeHelper(), lib);
  const running = () => { try { execFileSync('pgrep', ['-f', lib]); return true; } catch { return false; } };
  const base = await serve(t, { 'data/settings.json': '{"nowPlaying": false}' }, () => {}, { LANTERN_NOW_PLAYING: lib });
  const events = nowPlayingEvents(t, base);
  const items = () => events.filter(e => e[0] === 'nowPlaying' && e[1] !== 'null');
  await new Promise(r => setTimeout(r, 1500)); // long enough for a helper started at launch to have spoken
  assert.deepStrictEqual(items(), [], 'off at launch: nothing is asked of the Mac');
  assert.strictEqual(running(), false, 'off at launch: no helper process');
  assert.strictEqual((await post(base, '/now-playing', { command: 'toggle' })).status, 404, 'and there is no helper to press a button on');
  await post(base, '/settings', { nowPlaying: true });
  await until(() => items().length, 'the helper to start and say what plays');
  assert.strictEqual(running(), true, 'on: the helper process is up');
  assert.strictEqual((await post(base, '/now-playing', { command: 'toggle' })).status, 204);
  await post(base, '/settings', { nowPlaying: false });
  await until(() => events.findLast(e => e[0] === 'nowPlaying')?.[1] === 'null', 'the widget to go');
  await until(() => !running(), 'the helper process to exit');
  const seen = events.length;
  await new Promise(r => setTimeout(r, 2500)); // past the retry pause a killed helper would be restarted after
  assert.strictEqual(events.length, seen, 'switched off, it stays stopped');
  assert.strictEqual((await post(base, '/now-playing', { command: 'toggle' })).status, 404);
});

test('reviews: switched off, the review searches are not asked and the list is empty; switched on, they come back', async t => {
  const { gh, repo, queries: log } = ghRequests({ dace: [prNode(1, iso(Date.now()))] });
  const queries = () => fs.existsSync(path.join(path.dirname(gh), 'queries.log')) ? log() : ''; // the log starts with the first query
  const base = await serve(t, { 'data/settings.json': '{"githubLogin": "dace", "reviews": false}' }, () => {}, { LANTERN_GH: gh });
  await post(base, '/event', { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'go' });
  await post(base, '/settings', { github: true });
  await until(() => queries().includes('author:@me'), 'a refresh');
  assert.doesNotMatch(queries(), /user-review-requested|reviewed-by/, 'no review search is asked');
  assert.deepStrictEqual((await snapshot(base)).reviews ?? [], []);
  await post(base, '/settings', { reviews: true });
  await until(async () => (await snapshot(base)).reviews?.length === 1, 'the request to come back');
  assert.match(queries(), /user-review-requested:dace/);
  await post(base, '/settings', { reviews: false });
  await until(async () => ((await snapshot(base)).reviews ?? []).length === 0, 'the list to empty');
});

// CPU and memory (app/Usage.swift) go out as their own `event: usage`, for each session's processes and the ones they started,
// Lantern's own and the Mac's, and stop when settings.systemStats is off.
test('usage: a session\'s sample counts its process and the children it started, and goes out as its own event', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  const child = spawn(process.execPath, ['-e', "require('child_process').spawn('sleep', ['60']); setTimeout(() => {}, 60000)"], { stdio: 'ignore' });
  t.after(() => child.kill());
  const id = UUID(9);
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(child.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/work', prompt: 'go' }) });
  let usage;
  const blocks = await streamed(base, async blocks => {
    usage = await until(() => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1])).find(u => u.sessions[id]?.n >= 2), 'a sample with the session and its child');
  });
  assert.ok(usage.sessions[id].mem > 0, 'memory is the footprint of the tree');
  assert.ok(usage.sessions[id].cmp >= 0 && usage.sessions[id].cmp <= usage.sessions[id].mem, 'the compressed part of it');
  assert.ok(usage.lantern.n >= 1 && usage.lantern.mem > 0, 'Lantern\'s own');
  assert.ok(usage.lantern.procs.length > 0 && usage.lantern.procs.every(p => p.name && p.n > 0), 'Lantern\'s own come by name too');
  assert.ok(usage.mac.total > 0 && usage.mac.used > 0 && usage.mac.compressed >= 0 && usage.mac.compressed <= usage.mac.used && ['normal', 'warning', 'critical'].includes(usage.mac.pressure), 'the Mac\'s');
  assert.ok(!blocks.some(b => b.startsWith('data:') && b.includes('"cpu"')), 'the session snapshot doesn\'t carry it');
});

test('usage: a session\'s processes go out grouped by name, a known tool by its name, busiest first, the rest past seven as "other"', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  const dir = fs.mkdtempSync(path.join(tmp, 'tools-')), at = f => path.join(dir, f), WAIT = 'setTimeout(() => {}, 60000)';
  for (const f of ['node_modules/.bin/vite', 'node_modules/vitest/dist/workers/forks.js', 'next/server.js']) { fs.mkdirSync(path.dirname(at(f)), { recursive: true }); fs.writeFileSync(at(f), WAIT); }
  // node (the session) running: three sleeps; node running vite, a vitest worker, and a server.js that only sits in a folder
  // called next; Chrome and a helper of its; a login shell's "-zsh" (node underneath, so it's big enough to show); and eight
  // more names, one each. Each is [command, argv0, ...arguments].
  const app = '/Applications/Google Chrome.app/Contents', chrome = [['sleep', `${app}/MacOS/Google Chrome`, '60'], ['sleep', `${app}/Frameworks/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)`, '60']];
  const kids = [['sleep', 'sleep', '60'], ['sleep', 'sleep', '60'], ['sleep', 'sleep', '60'], ...chrome, [process.execPath, '-zsh', '-e', WAIT],
    ...['node_modules/.bin/vite', 'node_modules/vitest/dist/workers/forks.js', 'next/server.js'].map(f => [process.execPath, 'node', at(f)]),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(i => ['sleep', `p${i}`, '60'])];
  const code = `const { spawn } = require('child_process'); for (const [cmd, argv0, ...args] of ${JSON.stringify(kids)}) spawn(cmd, args, { argv0 }); ${WAIT}`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore', detached: true });
  t.after(() => process.kill(-child.pid));
  const id = 'aaaaaaaa-0000-4000-8000-000000000010';
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(child.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/work', prompt: 'go' }) });
  let s;
  await streamed(base, async blocks => {
    // the third sample with all eighteen, once starting up no longer counts as CPU
    s = await until(() => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1]).sessions[id]).filter(g => g?.n === 18)[2], 'a sample with all eighteen');
  });
  const by = Object.fromEntries(s.procs.map(p => [p.name, p]));
  assert.strictEqual(s.procs.length, 8, 'eight rows at most');
  assert.strictEqual(s.procs.at(-1).name, 'other', 'the eighth is the rest');
  assert.deepStrictEqual([by.node?.n, by.vite?.n, by.vitest?.n, by.sleep?.n, by.Chrome?.n], [2, 1, 1, 3, 2],
    'node (the session and the server.js in a folder called next), vite by its file, vitest by its package, the sleeps together, Chrome and its helper as one');
  assert.strictEqual(by.zsh?.n, 1, 'a login shell\'s "-zsh" is zsh');
  assert.strictEqual(by.other.n, 7, 'the seven smallest one-process groups');
  assert.strictEqual(s.procs.reduce((a, p) => a + p.n, 0), 18, 'every process counted once');
  const rows = s.procs.slice(0, -1);
  assert.ok(rows.every((p, i) => i === 0 || p.cpu < rows[i - 1].cpu || p.cpu === rows[i - 1].cpu && p.mem <= rows[i - 1].mem), `busiest first: ${JSON.stringify(rows)}`);
  assert.ok(s.procs.every(p => typeof p.cpu === 'number' && p.mem >= 0), 'each with its CPU and RAM');
});

test('usage: everything outside every row\'s tree goes out as "else", and a session\'s processes leave it when they become its own', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  // The test's own processes are told apart from the Mac's others by two fingerprints at once, 120 processes and 600 MB (else's names are by app,
  // so what else runs moves its totals; it would take both moving together, for as long as the wait lasts, to fool this). They are in no session's
  // tree until the session event, so they are in everything else first and in the session after: what leaves it is what the session took.
  const code = `const { spawn } = require('child_process'); for (let i = 0; i < 119; i++) spawn('sleep', ['60']); const b = require('crypto').randomBytes(600e6); setTimeout(() => console.log('ready'), 2000); setTimeout(() => b, 60000)`;
  const N = 120, MB = 400, usages = blocks => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1]));
  const id = 'aaaaaaaa-0000-4000-8000-000000000014';
  let was, now;
  await streamed(base, async blocks => {
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    t.after(() => process.kill(-child.pid));
    await new Promise(r => child.stdout.once('data', r)); // all started, its memory settled
    const seen = usages(blocks).length;
    was = await until(() => usages(blocks).length > seen + 1 ? usages(blocks).at(-1) : null, 'a sample with them in everything else'); // (they have no session yet, so that is where they are)
    await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(child.pid) },
      body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/work', prompt: 'go' }) });
    now = await until(() => usages(blocks).find(v => v.sessions[id]?.n >= N && v.sessions[id].mem >= MB && v.else.n <= was.else.n - N + 30 && v.else.mem <= was.else.mem - MB), 'the processes in the session and out of everything else');
  });
  assert.ok(now.else.procs.length <= 8 && now.else.n === now.else.procs.reduce((a, p) => a + p.n, 0), 'eight groups at most, every process counted once');
  assert.ok(now.else.cpu >= 0, 'with its totals');
});

test('usage: in everything else a process is named for the app it works for, not by itself', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  // a busy helper in no session's tree: its responsible process (what it inherited from the test run: a terminal, an app) is its app, so it tops
  // the groups under that name, never as "helper-x"
  const helper = spawn(process.execPath, ['-e', 'for (;;);'], { argv0: 'helper-x', detached: true, stdio: 'ignore' });
  t.after(() => process.kill(-helper.pid));
  let u;
  await streamed(base, async blocks => {
    u = await until(() => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1])).filter(v => v.else?.procs?.[0]?.cpu >= 50)[1], 'a sample where something busy tops everything else');
  });
  assert.ok(!u.else.procs.some(p => p.name === 'helper-x'), `helper-x is grouped under its app: ${JSON.stringify(u.else.procs.map(p => p.name))}`);
});

test('usage: past eight groups the shown ones are the four busiest and the biggest of the rest by memory, so an idle big process is not lost in "other"', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  // seven half-busy ones (each its own name), an idle one holding 300 MB, and the session's node: nine groups
  const busy = [1, 2, 3, 4, 5, 6, 7].map(i => `spawn(process.execPath, ['-e', 'setInterval(() => { const t = Date.now(); while (Date.now() - t < 50); }, 100)'], { argv0: 'busy${i}' });`).join(' ');
  const code = `const { spawn } = require('child_process'); ${busy} spawn(process.execPath, ['-e', 'const b = Buffer.alloc(300e6, 1); setTimeout(() => b, 60000)'], { argv0: 'idle-hog' }); setTimeout(() => {}, 60000)`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore', detached: true });
  t.after(() => process.kill(-child.pid));
  const id = 'aaaaaaaa-0000-4000-8000-000000000015';
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(child.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/work', prompt: 'go' }) });
  let s;
  await streamed(base, async blocks => {
    s = await until(() => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1]).sessions[id]).filter(g => g?.n === 9 && g.procs.some(p => p.name === 'busy7' && p.cpu > 0))[1], 'a sample with all nine busy');
  });
  const names = s.procs.map(p => p.name);
  assert.ok(names.includes('idle-hog'), `the idle 300 MB one is named: ${JSON.stringify(names)}`);
  assert.strictEqual(names.at(-1), 'other');
  assert.strictEqual(s.procs.length, 8);
  const rows = s.procs.slice(0, -1);
  assert.ok(rows.every((p, i) => i === 0 || p.cpu < rows[i - 1].cpu || p.cpu === rows[i - 1].cpu && p.mem <= rows[i - 1].mem), 'shown in the usual order, by CPU then RAM');
});

test('usage: WebKit\'s helper services are named for what they do', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  const code = `const { spawn } = require('child_process'); spawn('sleep', ['60'], { argv0: '/x/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU' }); setTimeout(() => {}, 60000)`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore', detached: true });
  t.after(() => process.kill(-child.pid));
  const id = 'aaaaaaaa-0000-4000-8000-000000000011';
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(child.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/work', prompt: 'go' }) });
  await streamed(base, async blocks => {
    await until(() => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1]).sessions[id]).find(g => g?.procs?.some(p => p.name === 'WebKit GPU')), 'a GPU service called "WebKit GPU"');
  });
});

test('usage: a tool a session started that daemonized stays with it, by the variable Claude Code sets on what it starts; another session\'s, or one without it, does not', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  const WAIT = 'setTimeout(() => {}, 60000)', dir = fs.mkdtempSync(path.join(tmp, 'daemons-'));
  // a live tool of the session (it carries the variable), then three tools that start a node of their own and exit, so it's launchd's child: the session's, another's and one with no variable
  // (node, not sleep: macOS withholds the environment of its own signed tools, which is why a daemonized `sleep` can't be claimed)
  // each daemon records its pid, so the test can tell when it has really started
  const daemon = name => `const d = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { argv0: '${name}', detached: true, stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(path.join(dir, name))}, String(d.pid)); d.unref()`;
  const tool = (socket, js) => `spawn(process.execPath, ['-e', ${JSON.stringify(js)}], { env: Object.fromEntries(Object.entries({ ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: ${JSON.stringify(socket)} }).filter(([, v]) => v)), stdio: 'ignore' });`;
  // the session itself carries another session's value (it was started from one): that mustn't be taken for its own
  const code = `const { spawn } = require('child_process'); ${tool('/s/mine', WAIT)} setTimeout(() => { ${tool('/s/mine', daemon('mine-daemon'))} ${tool('/s/other', daemon('other-daemon'))} ${tool('', daemon('bare-daemon'))} }, 500); ${WAIT}`;
  const child = spawn(process.execPath, ['-e', code], { env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: '/s/outer' }, stdio: 'ignore', detached: true });
  t.after(() => process.kill(-child.pid));
  const id = 'aaaaaaaa-0000-4000-8000-000000000012';
  await fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(child.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/work', prompt: 'go' }) });
  await streamed(base, async blocks => {
    const names = () => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1]).sessions[id]?.procs?.map(p => p.name) ?? []);
    await until(() => names().find(n => n.includes('mine-daemon')), 'the session\'s own daemon in its processes');
    // all three started and are launchd's now (until the tool that started one exits, it's that tool's child, so the session's by its tree, rightly)
    const adrift = n => { try { return execFileSync('ps', ['-o', 'ppid=', '-p', fs.readFileSync(path.join(dir, n), 'utf8')], { encoding: 'utf8' }).trim() === '1'; } catch { return false; } };
    await until(() => ['mine-daemon', 'other-daemon', 'bare-daemon'].every(adrift), 'all three daemons started and reparented to launchd');
    const from = names().length;
    await until(() => names().length >= from + 5, 'five samples with them all running');
    assert.ok(names().slice(from).every(n => !n.includes('other-daemon') && !n.includes('bare-daemon')), 'only the session\'s own, by its variable');
  });
});

test('usage: a session that gets a new process (resumed) claims the new process\'s daemonized tools, not just its first one\'s', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  const WAIT = 'setTimeout(() => {}, 60000)';
  const daemon = name => `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { argv0: '${name}', detached: true, stdio: 'ignore' }).unref()`;
  const tool = (socket, js) => `spawn(process.execPath, ['-e', ${JSON.stringify(js)}], { env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: ${JSON.stringify(socket)} }, stdio: 'ignore' });`;
  const claude = code => { const c = spawn(process.execPath, ['-e', `const { spawn } = require('child_process'); ${code} ${WAIT}`], { stdio: 'ignore', detached: true }); t.after(() => process.kill(-c.pid)); return c; };
  const id = 'aaaaaaaa-0000-4000-8000-000000000013';
  const post = c => fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-pid': String(c.pid) },
    body: JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: '/work', prompt: 'go' }) });
  const first = claude(tool('/s/first', WAIT));
  await post(first);
  await streamed(base, async blocks => {
    const procs = () => blocks.filter(b => b.startsWith('event: usage')).map(b => JSON.parse(b.split('data: ')[1]).sessions[id]).filter(Boolean);
    await until(() => procs().find(g => g.n >= 2), 'the first process and its tool, whose value is now known');
    // the session is resumed: the same id in a new process, whose tools carry a value of their own
    const second = claude(`${tool('/s/second', WAIT)} setTimeout(() => { ${tool('/s/second', daemon('second-daemon'))} }, 500);`);
    await post(second);
    await until(() => procs().find(g => g.procs?.some(p => p.name === 'second-daemon')), 'the new process\'s daemon in the session');
  });
});

test('usage: with systemStats off nothing is sampled or sent', async t => {
  const base = await serve(t, {}, () => {}, { LANTERN_USAGE_SECONDS: '0.2' });
  await post(base, '/settings', { systemStats: false });
  const blocks = await streamed(base, () => wait(1000));
  assert.deepStrictEqual(blocks.concat(blocks.opening).filter(b => b.startsWith('event: usage')), []);
});

// The review desk (the review-desk skill) leaves one record per PR in ~/.firefly/reviews. The server sends them newest first (a follow-up
// by its newest post), each with its PR's url, skips a file that isn't a whole record, keeps a link only when it goes to GitHub,
// notices a new file, and sends the inbox session (firefly's ~/.firefly/inbox) along. What the page remembers per PR (when it last
// opened a record, when it dismissed one) is kept only for PRs still listed, a priority until its PR ends; the desk's files are never touched.
test('the review desk\'s records are read, newest first, with half files skipped, the inbox along, and what the page keeps about them pruned', async t => {
  const rec = (pr, at, more = {}) => JSON.stringify({ repo: 'o/app', pr, title: `PR ${pr}`, kind: 'review', status: 'ready', head: `h${pr}`, at, ...more });
  let home;
  const base = await serve(t, {
    '.firefly/inbox': 'desk-session\n',
    '.firefly/reviews/o__app__1.json': rec(1, '2026-11-01T10:00:00Z', { url: 'https://github.com/O/App/pull/1', posted: 'https://github.com/O/App/pull/1#c9', askUrl: 'https://github.com/O/App/pull/1#issuecomment-7' }),
    '.firefly/reviews/o__app__2.json': rec(2, '2026-11-03T10:00:00Z', { kind: 'mention', head: undefined, url: 'javascript:alert(1)', posted: 'http://evil.example/x', askUrl: 'javascript:alert(2)', closed: { state: 'merged', at: '2026-11-03T11:00:00Z' } }),
    '.firefly/reviews/o__app__6.json': rec(6, '2026-11-02T10:00:00Z', { kind: 'followup', head: undefined, lastActivity: '2026-11-03T12:00:00Z',
      activity: [{ at: '2026-11-03T12:00:00Z', author: 'sam', url: 'https://github.com/o/app/pull/6#c1' }, { at: '2026-11-03T11:00:00Z', author: 'eve', url: 'file:///etc/passwd' }] }),
    '.firefly/reviews/o__app__3.json': '{"repo": "o/app", "pr": 3, "sta',
    '.firefly/reviews/o__app__4.json': '[1, 2]',
    '.firefly/reviews/notes.txt': 'not a record',
  }, h => home = h);
  const desk = async () => (await snapshot(base)).desk;
  const first = await desk();
  assert.deepStrictEqual(first.records.map(r => [r.pr, r.url, r.posted ?? null]), [[6, 'https://github.com/o/app/pull/6', null], [2, 'https://github.com/o/app/pull/2', null], [1, 'https://github.com/O/App/pull/1', 'https://github.com/O/App/pull/1#c9']],
    'newest first (a follow-up by its newest post); a url only to GitHub, else the PR\'s; the half file, the non-record and the .txt skipped');
  assert.deepStrictEqual(first.records.map(r => r.askUrl ?? null), [null, null, 'https://github.com/O/App/pull/1#issuecomment-7'], 'an ask\'s link only to GitHub');
  assert.deepStrictEqual(first.records[1].closed, { state: 'merged', at: '2026-11-03T11:00:00Z' }, 'closed goes through as written');
  assert.deepStrictEqual(first.records[0].activity.map(a => a.url ?? null), ['https://github.com/o/app/pull/6#c1', null], 'a post\'s link only to GitHub');
  assert.strictEqual(first.inbox, 'desk-session');
  fs.writeFileSync(path.join(home, '.firefly/reviews/o__app__5.json'), rec(5, '2026-11-04T10:00:00Z'));
  await until(async () => (await desk()).records[0].pr === 5, 'a new file to show up');
  const set = async body => (await post(base, '/settings', body)).status;
  const url6 = 'https://github.com/o/app/pull/6', gone = 'https://github.com/o/app/pull/99';
  for (const key of ['reviewSeen', 'dismissedReviews']) {
    assert.strictEqual(await set({ [key]: { [url6]: 'a|b', [gone]: 'a|b' } }), 204);
    assert.deepStrictEqual((await snapshot(base)).settings[key], { [url6]: 'a|b' }, `${key} kept only for listed PRs`);
    assert.strictEqual(await set({ [key]: { [url6]: 5 } }), 400, `${key}: a mark that isn't a string is refused`);
  }
  assert.strictEqual(await set({ reviewPriority: { [url6]: 0, [gone]: 1 } }), 204);
  assert.deepStrictEqual((await snapshot(base)).settings.reviewPriority, { [url6]: 0, [gone]: 1 }, 'a priority outlives its PR leaving the list (only a merged or closed PR drops it)');
  assert.ok(fs.existsSync(path.join(home, '.firefly/reviews/o__app__6.json')), 'the desk\'s file is still there');
  assert.ok((await desk()).records.some(r => r.pr === 6), 'the record is still sent: the page hides it');
  fs.rmSync(path.join(home, '.firefly/inbox'));
  await until(async () => (await desk()).inbox === null, 'the inbox released');
});

// The detail panel's "Ask the desk to post" (POST /desk/post): Lantern posts nothing to GitHub. It checks the ticked findings against the
// desk's record and hands them, with my note, to firefly's POST /desk-post-findings (beside its /events), which passes them to the
// session holding its inbox. Against stand-ins: a GitHub that records every call, and a firefly that records what it's asked.
async function recordingGitHub(t) {
  const seen = [], polls = [];
  const stub = http.createServer((req, res) => {
    if (req.url === '/graphql') { polls.push(1); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":{}}'); } // the PR poll: the account has loaded
    seen.push([req.method, req.url]);
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  t.after(() => stub.close());
  return { url: `http://127.0.0.1:${stub.address().port}`, seen, loaded: () => until(() => polls.length, 'the account to load') };
}
async function deskStub(t) {
  const asked = [], stub = { status: 200 };
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(404); return res.end(); } // Lantern's subscription to /events: not what's tested here
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { asked.push([req.method, req.url, req.headers['content-type'], JSON.parse(body)]); res.writeHead(stub.status); res.end(); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return Object.assign(stub, { url: `http://127.0.0.1:${server.address().port}/events`, asked });
}
const deskRecord = { repo: 'o/app', pr: 1, title: 'T', kind: 'review', status: 'ready', head: 'abc123', at: '2026-11-01T10:00:00Z', findings: [
  { severity: 'blocker', title: 'Race', detail: 'Two writers.', file: 'src/a.ts', line: 12 },
  { severity: 7, title: 'not a finding' },
  { severity: 'major', title: 'No line', file: 'src/b.ts' },
  { severity: 'nit', title: 'Unchecked' },
] }; // indices are places in the file: 1 isn't a finding (the page shows it as nothing), so 0, 2 and 3 can be posted
async function deskServer(t, extra) {
  const gh = await recordingGitHub(t), kc = keychain(JSON.stringify({ token: 'good' }));
  let home;
  const base = await serve(t, { 'data/settings.json': '{"githubAccounts":["octo"]}', '.firefly/reviews/o__app__1.json': JSON.stringify(deskRecord) }, h => home = h,
    { LANTERN_SECURITY: kc.security, LANTERN_GITHUB_API: gh.url, ...extra });
  await until(async () => (await snapshot(base)).desk.records.length === 1, 'the record'); await gh.loaded();
  const url = 'https://github.com/o/app/pull/1';
  const send = async (over = {}) => { const r = await post(base, '/desk/post', { url, head: 'abc123', findings: [2, 0], note: 'Keep it short', ...over }); return [r.status, r.status === 204 ? null : await r.json()]; };
  return { gh, send, url, base, file: () => fs.readFileSync(path.join(home, '.firefly/reviews/o__app__1.json'), 'utf8') };
}
test('the desk panel hands the ticked findings and my note to firefly for the review desk, and calls GitHub for none of it', async t => {
  const lpr = await deskStub(t), { gh, send, url, base, file } = await deskServer(t, { FIREFLY_URL: lpr.url });
  for (const bad of [{ findings: [] }, { findings: [0, 0] }, { findings: [4] }, { findings: [1] }, { findings: [-1] }, { findings: 'all' }, { note: 5 }, { note: 'x'.repeat(4001) }, { url: 'http://github.com/o/app/pull/1' }]) assert.strictEqual((await send(bad))[0], 400, JSON.stringify(bad));
  assert.strictEqual((await send({ url: 'https://github.com/o/app/pull/9' }))[0], 404);
  assert.strictEqual((await send({ head: 'old' }))[0], 409, 'notes the page never saw');
  assert.deepStrictEqual(lpr.asked, [], 'nothing refused reached firefly');
  assert.deepStrictEqual((await snapshot(base)).desk.records[0].findings.map(f => f.title), ['Race', 'not a finding', 'No line', 'Unchecked'], 'the page gets every entry in its place in the file');

  assert.deepStrictEqual(await send(), [204, null]);
  assert.deepStrictEqual(lpr.asked, [['POST', '/desk-post-findings', 'application/json', { url, head: 'abc123', findings: [0, 2], note: 'Keep it short' }]], 'the file\'s indices in order, the head, the note');
  assert.deepStrictEqual(await send({ note: undefined }), [204, null]);
  assert.deepStrictEqual(lpr.asked[1][3].note, '', 'no note is an empty one');
  assert.deepStrictEqual(gh.seen, [], 'no call to GitHub');
  assert.strictEqual(file(), JSON.stringify(deskRecord), 'the desk writes what it posted, not Lantern');
});

test('when no session holds the inbox, or firefly is off or not answering, the panel hears why and nothing is sent', async t => {
  const lpr = await deskStub(t);
  lpr.status = 409;
  const held = await deskServer(t, { FIREFLY_URL: lpr.url });
  assert.deepStrictEqual(await held.send(), [502, { error: 'No session holds the review desk\'s inbox, so nothing was sent.' }]);
  assert.strictEqual(lpr.asked.length, 1, 'firefly was asked, and refused');
  const off = await deskServer(t, { FIREFLY_URL: '' });
  assert.deepStrictEqual(await off.send(), [502, { error: 'firefly is off, so the desk can\'t be asked.' }]);
  const closed = http.createServer(); await new Promise(r => closed.listen(0, '127.0.0.1', r)); const port = closed.address().port; await new Promise(r => closed.close(r));
  const gone = await deskServer(t, { FIREFLY_URL: `http://127.0.0.1:${port}/events` });
  assert.deepStrictEqual(await gone.send(), [502, { error: 'firefly isn\'t answering, so nothing was sent.' }]);
  assert.deepStrictEqual([held.gh.seen, off.gh.seen, gone.gh.seen], [[], [], []], 'no call to GitHub');
});

// Links into the detail panel: the app posts the lantern://review/<owner>/<repo>/<pr>#<anchor> it was opened with to /desk/show, which
// tells the pages (the app's window acts on it) what to open. What doesn't fit the patterns is dropped, never passed on.
test('/desk/show passes on only what fits its patterns', async t => {
  const base = await serve(t);
  const shown = [];
  const req = http.get(base + '/events', res => { let text = ''; res.on('data', c => { text += c; for (const m of text.matchAll(/^event: show\ndata: (.*)$/gm)) shown.push(JSON.parse(m[1])); text = text.slice(text.lastIndexOf('\n\n') + 2); }); });
  t.after(() => req.destroy());
  await wait(200);
  const cases = [
    [{ url: 'lantern://review/o/app/12#finding-3' }, { repo: 'o/app', pr: 12, anchor: 'finding-3' }],
    [{ url: 'lantern://review/My-Org/.github/007/#ask' }, { repo: 'My-Org/.github', pr: 7, anchor: 'ask' }],
    [{ url: 'lantern://review/o/app/12#finding-3"><script>' }, { repo: 'o/app', pr: 12, anchor: '' }],
    [{ url: 'lantern://review/o/app/12#finding-' }, { repo: 'o/app', pr: 12, anchor: '' }],
    [{ url: 'lantern://review/o/app/12;rm -rf ~#summary' }, { repo: '', pr: 0, anchor: 'summary' }],
    [{ url: 'lantern://review/o/a$b/12' }, { repo: '', pr: 0, anchor: '' }],
    [{ url: 'lantern://review/o%2Fx/app/1' }, { repo: '', pr: 0, anchor: '' }],
    [{ url: 'lantern://review/o/app/0' }, { repo: '', pr: 0, anchor: '' }],
    [{ url: 'lantern://review/o/app/1234567890' }, { repo: '', pr: 0, anchor: '' }],
    [{ url: 'http://localhost:7717/review/o/app/12#summary' }, { repo: '', pr: 0, anchor: 'summary' }],
    [{ url: 'lantern://other/o/app/12#summary' }, { repo: '', pr: 0, anchor: 'summary' }],
    [{ url: 'lantern://review/o/app/12#a#summary' }, { repo: 'o/app', pr: 12, anchor: '' }],
    [{ url: 42 }, { repo: '', pr: 0, anchor: '' }],
  ];
  for (const [body, want] of cases) {
    const before = shown.length;
    assert.strictEqual((await post(base, '/desk/show', body)).status, 204);
    await until(() => shown.length > before, 'the show event');
    assert.deepStrictEqual(shown.at(-1), want, JSON.stringify(body));
  }
  const plain = await fetch(base + '/desk/show', { method: 'POST', body: JSON.stringify(cases[0][0]) });
  assert.strictEqual(plain.status, 404, 'only a JSON post, which other websites can\'t send');
});

// The code each finding cites (POST /desk/code): the PR's change from GitHub's pull files API when a hunk holds the cited line, else the file
// at the record's head from the contents API, against a stand-in GitHub.
test('the finding view gets the PR\'s change around each cited line, else the file at head, else null; each fetched once', async t => {
  const seen = [], file = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const patch = '@@ -1,4 +1,5 @@\n line 1\n-old 2\n+line 2\n+line 3\n line 4\n\\ No newline at end of file';
  const stub = http.createServer((req, res) => {
    const reply = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    seen.push(req.url);
    if (req.url === '/graphql') return reply(200, { data: {} });
    if (req.url === '/repos/o/app/pulls/1/files?per_page=100&page=1') return reply(200, [{ filename: 'src/b c.ts', patch }, { filename: 'img.png' }]);
    if (req.url === '/repos/o/app/contents/src/b%20c.ts?ref=abc1234') return reply(200, { encoding: 'base64', content: Buffer.from(file).toString('base64').replace(/(.{60})/g, '$1\n') });
    reply(404, { message: 'Not Found' });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  t.after(() => stub.close());
  const kc = keychain(JSON.stringify({ token: 'good' }));
  const findings = [
    { severity: 'major', title: 'In the change', file: 'src/b c.ts', line: 2 },
    { severity: 'minor', title: 'Unchanged code', file: 'src/b c.ts', line: 'L18-L20' },
    { severity: 'nit', title: 'Past the end', file: 'src/b c.ts', line: 99 },
    { severity: 'nit', title: 'Gone', file: 'gone.ts', line: 1 },
    { severity: 'nit', title: 'Climbs out', file: '../secret', line: 1 },
    { severity: 'nit', title: 'No file' },
  ];
  const base = await serve(t, { 'data/settings.json': '{"githubAccounts":["octo"]}', '.firefly/reviews/o__app__1.json': JSON.stringify({ repo: 'o/app', pr: 1, kind: 'review', status: 'ready', head: 'abc1234', findings }),
    '.firefly/reviews/o__app__2.json': JSON.stringify({ repo: 'o/app', pr: 2, kind: 'review', status: 'ready', findings }) }, () => {}, { LANTERN_SECURITY: kc.security, LANTERN_GITHUB_API: `http://127.0.0.1:${stub.address().port}` });
  await until(async () => (await snapshot(base)).desk.records.length === 2, 'the records');
  const code = async url => { const r = await post(base, '/desk/code', { url }); return [r.status, r.status === 200 ? await r.json() : null]; };
  await until(async () => (await code('https://github.com/o/app/pull/1'))[1]?.[0], 'the account to load');
  const [status, out] = await code('https://github.com/o/app/pull/1');
  assert.strictEqual(status, 200);
  const l = (kind, old, nu, text) => ({ kind, old, new: nu, text });
  assert.deepStrictEqual(out[0], { diff: true, mark: [2, 2], lines: [l(' ', 1, 1, 'line 1'), l('-', 2, 0, 'old 2'), l('+', 0, 2, 'line 2'), l('+', 0, 3, 'line 3'), l(' ', 3, 4, 'line 4')] },
    'the hunk, numbered on both sides, without the no-newline note');
  assert.deepStrictEqual(out[1], { diff: false, mark: [18, 20], lines: Array.from({ length: 18 }, (_, i) => l(' ', 0, i + 3, `line ${i + 3}`)) }, 'not in any hunk: the file at head, fifteen either side, clamped');
  assert.deepStrictEqual(out.slice(2), [null, null, null, null], 'past the end, a file GitHub doesn\'t have, a path out of the repo, no file');
  assert.ok(!seen.some(u => u.includes('secret')), 'a path out of the repo is never asked for');
  const asked = seen.length;
  await code('https://github.com/o/app/pull/1');
  assert.deepStrictEqual(seen.slice(asked).filter(u => u !== '/graphql'), ['/repos/o/app/contents/gone.ts?ref=abc1234'], 'the patches and the file it has are kept; the one it didn\'t get is asked for again');
  assert.deepStrictEqual(await code('https://github.com/o/app/pull/2'), [404, null], 'no head: nothing to show it at');
  assert.deepStrictEqual(await code('https://github.com/o/app/pull/9'), [404, null], 'no such record');
});
