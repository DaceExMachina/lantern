// Builds test/seen/main.swift with app/Seen.swift and runs it: Lantern.app hides its page while nobody can see it, the
// lid shut over the built-in display included (a Mac kept awake with pmset disablesleep). It also checks lidIsShut reads
// the same lid state as ioreg.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

test('Lantern.app knows when nobody can see its window', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-seen-'));
  try {
    execFileSync('swiftc', ['-o', path.join(tmp, 'seen'), 'app/Seen.swift', 'test/seen/main.swift'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
    let out = '';
    try { out = execFileSync(path.join(tmp, 'seen'), { encoding: 'utf8', timeout: 30000 }); } catch (e) { assert.fail(e.stdout + e.stderr); }
    assert.doesNotMatch(out, /FAIL/);
    const shut = /"AppleClamshellState" = Yes/.test(execFileSync('ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '1'], { encoding: 'utf8' }));
    assert.match(out, new RegExp(`^lid ${shut ? 'shut' : 'open'}$`, 'm'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
