import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { ProcessResult } from '../test-support/process.ts';
import packageJson from '../package.json' with { type: 'json' };
import { stopProcessTree } from '../test-support/process.ts';

test('CLI help exposes bare auto entrypoint', async () => {
  const result = await runNode(['src/cli.ts', '--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /token-work \[--db data\/usage\.sqlite\]/);
  assert.match(result.stdout, /--api-port 4173\|0/);
  assert.match(result.stdout, /--ui-port 5173\|0/);
  assert.match(result.stdout, /Use port 0 to let the OS assign a free local port/);
});

test('bare CLI starts the UI before its scheduled collection begins', async () => {
  const fixture = createAutoFixture();
  const { child, output } = startBareCli(fixture, []);

  try {
    const apiPort = await waitForCliApiPort(child, output);
    assert.match(output.stdout, /\[token-work\] UI  http:\/\/127\.0\.0\.1:\d+/);
    assert.match(output.stdout, /\[token-work\] API http:\/\/127\.0\.0\.1:\d+/);
    const data = await waitForData(apiPort);
    assert.equal(data.meta.runtime.packageVersion, packageJson.version);
    assert.equal(data.meta.runtime.counts.tokenEventRows, 0);
    assert.equal(data.meta.dataMode.id, 'empty');
    const live = await getJson(apiPort, '/api/live');
    assert.equal(live.autoCollectEnabled, true);
    assert.equal(live.refreshIntervalSeconds, 300);
    assert.equal(live.collectionState.status, 'idle');
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

test('bare CLI dry-run-only starts UI without writing usage', async () => {
  const fixture = createAutoFixture();
  const { child, output } = startBareCli({
    ...fixture, env: { ...fixture.env, SCHEDULED_COLLECT_ENABLED: '1' }
  }, ['--dry-run-only']);

  try {
    const apiPort = await waitForCliApiPort(child, output);
    assert.match(output.stdout, /\[token-work\] UI  http:\/\/127\.0\.0\.1:\d+/);
    assert.match(output.stdout, /\[token-work\] API http:\/\/127\.0\.0\.1:\d+/);
    const data = await waitForData(apiPort);
    assert.equal(data.meta.runtime.counts.sessionRows, 0);
    assert.equal(data.meta.runtime.counts.tokenEventRows, 0);
    assert.equal(data.meta.dataMode.id, 'empty');
    const live = await getJson(apiPort, '/api/live');
    assert.equal(live.autoCollectEnabled, false);
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

test('bare CLI no-collect starts UI without scanning or writing usage', async () => {
  const fixture = createAutoFixture({ enabled: true });
  const { child, output } = startBareCli(fixture, ['--no-collect']);

  try {
    const apiPort = await waitForCliApiPort(child, output);
    assert.match(output.stdout, /\[token-work\] UI  http:\/\/127\.0\.0\.1:\d+/);
    assert.match(output.stdout, /\[token-work\] API http:\/\/127\.0\.0\.1:\d+/);
    const data = await waitForData(apiPort);
    assert.equal(data.meta.runtime.counts.sessionRows, 0);
    assert.equal(data.meta.runtime.counts.tokenEventRows, 0);
    assert.equal(data.meta.dataMode.id, 'empty');
    const live = await getJson(apiPort, '/api/live');
    assert.equal(live.autoCollectEnabled, false);
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

test('start command enables scheduled collection without blocking the UI', async () => {
  const fixture = createAutoFixture();
  const { child, output, cli } = startCli(fixture, ['start']);

  try {
    const apiPort = await waitForCliApiPort(child, output, cli);
    assert.match(output.stdout, /\[token-work\] UI  http:\/\/127\.0\.0\.1:\d+/);
    assert.match(output.stdout, /\[token-work\] API http:\/\/127\.0\.0\.1:\d+/);
    const data = await waitForData(apiPort);
    assert.equal(data.meta.runtime.counts.tokenEventRows, 0);
    assert.equal(data.meta.dataMode.id, 'empty');
    const live = await getJson(apiPort, '/api/live');
    assert.equal(live.autoCollectEnabled, true);
    assert.equal(live.collectionState.status, 'idle');
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

test('start command keeps explicit no-collect read-only', async () => {
  const fixture = createAutoFixture();
  const { child, output, cli } = startCli(fixture, ['start'], ['--no-collect']);

  try {
    const apiPort = await waitForCliApiPort(child, output, cli);
    const data = await waitForData(apiPort);
    assert.equal(data.meta.runtime.counts.tokenEventRows, 0);
    assert.equal(data.meta.dataMode.id, 'empty');
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

test('CLI shutdown releases API and UI ports', async () => {
  const fixture = createAutoFixture();
  const { child, output, cli } = startCli(fixture, ['start'], ['--no-collect']);

  try {
    await waitForCliApiPort(child, output, cli);
    await stopChildWithSignal(child, 'SIGINT');
    assert.equal(await canListen(cli.ready.apiPort), true);
    assert.equal(await canListen(cli.ready.uiPort), true);
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

test('Ctrl+C during startup releases the API port', async () => {
  const fixture = createAutoFixture();
  const apiPort = await freePort();
  const { child } = startCli(fixture, ['start'], ['--no-collect'], { apiPort, uiPort: await freePort() });

  try {
    await waitForPortInUse(apiPort);
    await stopChildWithSignal(child, 'SIGINT');
    assert.equal(await canListen(apiPort), true);
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

function recordCliRequests(fixture) {
  // 记录真实 HTTP 请求，检查就绪探测没有先下载完整看板。
  const probe = join(fixture.dir, 'requests.mjs');
  const paths = join(fixture.dir, 'paths.txt');
  writeFileSync(probe, `
    import { channel } from 'node:diagnostics_channel';
    import { appendFileSync } from 'node:fs';
    channel('undici:request:create').subscribe(({ request }) => {
      appendFileSync(${JSON.stringify(paths)}, request.path + '\\n');
    });
  `);
  fixture.env.NODE_OPTIONS += ' --import=' + pathToFileURL(probe).href;
  return () => readFileSync(paths, 'utf8').split('\n');
}

test('live command warms health totals when a startup collection is enabled', async () => {
  const fixture = createAutoFixture();
  fixture.env['SCHEDULED_COLLECT_RUN_ON_START'] = 'yes';
  const paths = recordCliRequests(fixture);
  const { child, output, cli } = startCli(fixture, ['live']);
  try {
    await waitForCliApiPort(child, output, cli);
    assert.ok(paths().includes('/api/source-health'));
    assert.ok(!paths().includes('/api/data'));
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

test('live command opens the live route without starting an immediate collection', async () => {
  const fixture = createAutoFixture();
  const paths = recordCliRequests(fixture);
  const { child, output, cli } = startCli(fixture, ['live']);

  try {
    const apiPort = await waitForCliApiPort(child, output, cli);
    assert.match(output.stdout, /\[token-work\] UI  http:\/\/127\.0\.0\.1:\d+\/live/);
    const requests = paths();
    assert.ok(requests.includes('/api/live'));
    assert.ok(!requests.includes('/api/data'));
    const data = await waitForData(apiPort);
    assert.equal(data.meta.runtime.counts.tokenEventRows, 0);
    const live = await getJson(apiPort, '/api/live');
    assert.equal(live.autoCollectEnabled, true);
    assert.equal(live.collectionState.status, 'idle');
  } finally {
    await stopChild(child);
    cleanupFixture(fixture);
  }
});

function createAutoFixture(scheduledCollect = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-auto-cli-'));
  const claudeRoot = join(dir, 'claude');
  const codexHome = join(dir, 'codex');
  const cursorRoot = join(dir, 'cursor');
  mkdirSync(join(claudeRoot, 'projects', 'token-work'), { recursive: true });
  mkdirSync(join(codexHome, 'sessions'), { recursive: true });
  mkdirSync(cursorRoot, { recursive: true });

  writeFileSync(join(claudeRoot, 'projects', 'token-work', 'claude-session.jsonl'), [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-17T01:00:00.000Z',
      requestId: 'req-auto-1',
      message: {
        id: 'msg-auto-1',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 100,
          output_tokens: 25,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 5
        }
      }
    })
  ].join('\n'), 'utf8');

  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    scheduledCollect,
    collectors: {
      claude: { roots: [claudeRoot], includeDesktopLocalAgent: false },
      codex: { homes: [codexHome], sessionSubdirs: ['sessions'] },
      cursor: { roots: [cursorRoot] }
    }
  }), 'utf8');

  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    env: {
      TOKEN_WORK_CONFIG: configPath,
      NODE_OPTIONS: '--no-warnings'
    }
  };
}

function startBareCli(fixture, extraArgs) {
  return startCli(fixture, [], extraArgs);
}

function startCli(fixture, commandArgs = [], extraArgs = [], ports: { apiPort?: number; uiPort?: number } = {}) {
  const cli = { ready: null };
  const child = spawn(process.execPath, [
    'src/cli.ts',
    ...commandArgs,
    '--db',
    fixture.dbPath,
    '--api-port',
    String(ports.apiPort || 0),
    '--ui-port',
    String(ports.uiPort || 0),
    '--no-open',
    ...extraArgs
  ], {
    cwd: process.cwd(),
    env: { ...process.env, ...fixture.env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: process.platform !== 'win32',
    windowsHide: true
  });
  child.on('message', message => {
    if (message && typeof message === 'object' && 'type' in message && message.type === 'ready') cli.ready = message;
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { output.stdout += chunk; });
  child.stderr.on('data', chunk => { output.stderr += chunk; });
  child.on('error', error => {
    output.stderr += `${output.stderr ? '\n' : ''}${error.stack || error.message}`;
  });
  return { child, output, cli };
}

function cliApiPort(output) {
  const match = output.stdout.match(/\[token-work\] API http:\/\/127\.0\.0\.1:(\d+)/);
  return match ? Number(match[1]) : null;
}

function cliReadyApiPort(cli) {
  return validPort(cli.ready?.apiPort) ? cli.ready.apiPort : null;
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function canListen(port) {
  return new Promise(resolveListen => {
    const server = createServer();
    server.once('error', () => resolveListen(false));
    server.once('listening', () => server.close(() => resolveListen(true)));
    server.listen(port, '127.0.0.1');
  });
}

function freePort(): Promise<number> {
  return new Promise(resolvePort => {
    const server = createServer();
    server.once('error', () => resolvePort(0));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForPortInUse(port) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!await canListen(port)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`CLI did not bind ${port}`);
}

async function waitForCliApiPort(child, output, cli = null) {
  const start = Date.now();
  while (Date.now() - start < 45000) {
    if (child.exitCode != null) {
      throw new Error(`CLI exited before API became ready\nstdout=${output.stdout}\nstderr=${output.stderr}`);
    }
    const port = cli ? cliReadyApiPort(cli) : cliApiPort(output);
    if (port) return port;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`CLI API did not become ready\nstdout=${output.stdout}\nstderr=${output.stderr}`);
}

async function getJson(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  if (!response.ok) assert.fail(await response.text());
  return response.json();
}

function cleanupFixture(fixture) {
  rmSync(fixture.dir, { recursive: true, force: true });
}

async function waitForData(port, { tokenEventRows = null } = {}) {
  const start = Date.now();
  while (Date.now() - start < 15000) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/data`);
      if (response.ok) {
        const data = await response.json();
        if (tokenEventRows == null || data.meta.runtime.counts.tokenEventRows >= tokenEventRows) return data;
      }
    } catch {
      // Retry while the CLI starts its local services.
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`server did not start on ${port}`);
}

function stopChild(child) {
  return stopProcessTree(child, { detached: process.platform !== 'win32' });
}

function stopChildWithSignal(child, signal) {
  if (!child || child.exitCode != null) return Promise.resolve();
  return new Promise<void>((resolveStop, rejectStop) => {
    const timer = setTimeout(() => rejectStop(new Error(`CLI did not exit after ${signal}`)), 5000);
    child.once('close', () => {
      clearTimeout(timer);
      resolveStop();
    });
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (error) {
      clearTimeout(timer);
      rejectStop(error);
    }
  });
}

function runNode(argv) {
  return new Promise<ProcessResult>(resolve => {
    const child = spawn(process.execPath, argv, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.on('error', error => resolve({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
  });
}

test('CLI loads import help and report handlers on demand', async () => {
  const help = await runNode(['src/cli.ts', 'import-usage', '--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /daily, weekly, monthly, session, blocks/);
  const dir = mkdtempSync(join(tmpdir(), 'token-work-lazy-'));
  try {
    const report = await runNode(['src/cli.ts', 'report', '--format=json', '--db', join(dir, 'usage.sqlite')]);
    assert.equal(report.code, 0, report.stderr);
    assert.ok(JSON.parse(report.stdout));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
