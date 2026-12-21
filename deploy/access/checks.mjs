import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { split, publish } from './split.mjs';

const read = path => readFileSync(path, 'utf8');
const local = name => read(new URL(name, import.meta.url));
const fixture = () => JSON.parse(local('synthetic.json'));

test('synthetic inventory and rejected changes', () => {
  const stages = split(fixture());
  assert.deepEqual(Object.values(stages).map(items => items.length), [11, 3, 1]);
  assert.deepEqual(stages.app.map(i => i.kind), ['CronJob', 'Service', 'Deployment']);
  assert.equal(stages.ingress[0].kind, 'Ingress');
  for (const change of [
    items => items.pop(), items => items.push(items[0]), items => items[1] = items[0],
    items => items[0].kind = 'Secret', items => items[0].apiVersion = 'v1',
    items => items[0].metadata.namespace = 'other', items => items[0].metadata.name += '-x',
    items => items[0].metadata.labels = {}, items => items[0].spec.podSelector = {},
    ...[4, 5].flatMap(index => [
      items => items[index].spec.volumeName = 'existing',
      items => delete items[index].spec.volumeName,
      items => items[index].spec.storageClassName = 'other',
      items => items[index].spec.resources.requests.storage = '2Gi',
      items => items[index].spec.accessModes = ['ReadWriteMany']
    ]),
    items => items.at(-1).spec.rules[0].host = 'other',
    items => items.at(-1).spec.tls[0].secretName = 'other',
    items => items.at(-2).spec.template.spec.hostNetwork = true,
    items => items.at(-2).spec.template.spec.volumes.push({ hostPath: { path: '/' } }),
    items => items.at(-2).spec.template.spec.serviceAccountName = 'other',
    items => items.at(-2).spec.template.spec.imagePullSecrets = [{ name: 'other' }],
    items => items.at(-2).spec.template.spec.initContainers[0].securityContext.privileged = true,
    items => items.at(-2).spec.template.spec.containers[0].env.at(-1).valueFrom.secretKeyRef.name = 'other',
    items => items.at(-2).spec.template.spec.containers[0].image = 'other:latest'
  ]) {
    const list = fixture();
    change(list.items);
    assert.throws(() => split(list));
  }
});

test('renderer contract', async () => {
  const { render } = await import('../render.mjs');
  const digest = c => 'sha256:' + c.repeat(64);
  for (const privateRegistry of [true, false]) {
    const list = render({
      privateRegistry, app: digest('a'), postgres: digest('b'), valkey: digest('c'),
      entrypoint: 'websecure', dns: { namespace: 'system', key: 'test.io/app', value: 'resolver' },
      traefik: { namespace: 'edge', key: 'component', value: 'proxy' }
    });
    split(JSON.parse(JSON.stringify(list)));
  }
});

const stub = String.raw`#!/usr/bin/python3 -IS
import json, os, signal, sys, time
from pathlib import Path
base = Path(__file__).parent
args = sys.argv[1:]
data = sys.stdin.buffer.read()
with (base/'calls').open('a') as log:
    print(json.dumps([args, dict(os.environ), os.getcwd(), data.decode()]), file=log)
print('private diagnostic', file=sys.stderr)
mode = (base/'mode').read_text()
if 'get' in args:
    if mode == 'timeout': time.sleep(10)
    if mode == 'interrupt': os.kill(os.getppid(), signal.SIGINT)
    if mode == 'default' and '{{if .spec.defaultBackend}}conflict' in args[-1]:
        print('conflict')
    if mode == 'host' and '(eq . "mailbridge.outlog.eu")' in args[-1]:
        print('conflict')
    if mode == 'wildcard' and '(eq . "*.outlog.eu")' in args[-1]:
        print('conflict')
    if mode == 'name' and '--field-selector' in args:
        print('mailbridge-mcp-app blocked')
    if mode == 'instance' and '-l' in args:
        print('unexpected ok')
    for line in (base/'live').read_text().splitlines():
        obj = json.loads(line)
        if args[8].split('.')[0] == obj['kind'].lower().replace('policy', 'policie') + 's':
            unready = mode == 'unready' and obj['kind'] == 'Deployment'
            print(obj['metadata']['name'], 'blocked' if unready else 'ok')
elif 'create' in args:
    print('private output')
    if '--dry-run=server' in args:
        if mode == 'dry': sys.exit(1)
    else:
        if mode == 'fail' and (base/'live').stat().st_size: sys.exit(1)
        with (base/'live').open('ab') as live: live.write(data)
else: sys.exit(2)
`;

function replaceOnce(source, expected, replacement) {
  assert.equal(source.split(expected).length, 2, 'Expected exactly one occurrence of ' + expected);
  return source.replace(expected, () => replacement);
}

function setup(t) {
  const temp = realpathSync(mkdtempSync(tmpdir() + '/mailbridge-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = temp + '/bundle';
  publish(fixture(), root);
  const path = name => root + '/' + name;
  const put = (name, value) => writeFileSync(path(name), value, { mode: 0o600 });
  const digest = createHash('sha256').update(read(path('SHA256SUMS'))).digest('hex');
  for (const name of ['lock', 'kubeconfig', 'mode', 'live', 'calls']) put(name, '');
  put('kubectl', stub);
  chmodSync(path('kubectl'), 0o700);
  let wrapper = local('mailbridge-deploy');
  assert.match(wrapper, /^KUBECTL = ROOT \/ 'kubectl'$/m);
  wrapper = replaceOnce(wrapper, '/etc/mailbridge-deploy', root);
  wrapper = replaceOnce(wrapper, 'OWNER = 0', 'OWNER = ' + process.getuid());
  wrapper = replaceOnce(wrapper, 'in path.parents:', 'in list(path.parents)[:2]:');
  put('wrapper', wrapper);
  chmodSync(path('wrapper'), 0o700);
  function run(command, success = false) {
    const result = spawnSync(path('wrapper'), command.split(' '), {
      encoding: 'utf8', env: { HOME: temp, PATH: temp, KUBECONFIG: 'bad', PYTHONPATH: temp, INJECT: 'bad' }
    });
    assert.ifError(result.error);
    assert.equal(result.status, success ? 0 : 1, command + ' ' + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private|Traceback/);
    if (!success) assert.equal(result.stderr, 'Deployment stopped. Administrator inspection required.\n');
    return result.stdout.trim();
  }
  const authorize = stage => put('authorized-stage', stage + ' ' + digest + '\n');
  const calls = () => read(path('calls')).split('\n').filter(Boolean).map(JSON.parse);
  return { path, put, run, authorize, calls };
}

test('closed argv, trust checks, integrity, prerequisites and replay', t => {
  const { path, run, put, authorize, calls } = setup(t);
  for (const cmd of ['apply app', 'create app extra', 'status x', 'dry-run ../app', 'create bootstrap',
    'dry-run app', 'dry-run ingress', 'get secrets', 'delete bootstrap']) run(cmd);
  authorize('bootstrap');
  chmodSync(path('authorized-stage'), 0o644);
  run('create bootstrap');
  assert.ok(existsSync(path('authorized-stage')));
  unlinkSync(path('authorized-stage'));
  authorize('app');
  run('create bootstrap');
  assert.ok(!existsSync(path('authorized-stage')));
  chmodSync(path('kubeconfig'), 0o644);
  run('status');
  chmodSync(path('kubeconfig'), 0o600);
  put('app.jsonl', read(path('app.jsonl')) + ' ');
  authorize('bootstrap');
  run('create bootstrap');
  assert.ok(!existsSync(path('authorized-stage')));
  unlinkSync(path('app.jsonl'));
  symlinkSync(path('bootstrap.jsonl'), path('app.jsonl'));
  run('status');
  assert.deepEqual(calls(), []);
});

test('kubectl must be a private single-link regular file with mode 0700', t => {
  const { path, run, calls } = setup(t);
  const binary = path('kubectl');
  for (const mode of [0o755, 0o750, 0o500, 0o600]) {
    chmodSync(binary, mode);
    run('status');
  }
  chmodSync(binary, 0o700);
  renameSync(binary, path('original'));
  symlinkSync(path('original'), binary);
  run('status');
  unlinkSync(binary);
  linkSync(path('original'), binary);
  run('status');
  assert.deepEqual(calls(), []);
});

test('unknown resource kind fails even with matching checksums', t => {
  const { path, put, run, calls } = setup(t);
  const bytes = read(path('bootstrap.jsonl')).replace('"kind":"NetworkPolicy"', '"kind":"Secret"');
  assert.ok(bytes.includes('"kind":"Secret"'));
  put('bootstrap.jsonl', bytes);
  const hash = createHash('sha256').update(bytes).digest('hex');
  put('SHA256SUMS', read(path('SHA256SUMS')).replace(/^[a-f0-9]{64}/, hash));
  run('status');
  assert.deepEqual(calls(), []);
});

test('timeout and interruption stop preflight with a fixed error', t => {
  const { path, put, run, authorize, calls } = setup(t);
  put('wrapper', replaceOnce(read(path('wrapper')), 'timeout=60', 'timeout=1'));
  for (const mode of ['timeout', 'interrupt']) {
    put('mode', mode);
    authorize('bootstrap');
    run('create bootstrap');
    assert.ok(!existsSync(path('authorized-stage')));
  }
  assert.deepEqual(calls().map(([argv]) => argv[7]), ['get', 'get']);
});

test('unready prerequisite blocks app creation', t => {
  const { path, put, run, authorize, calls } = setup(t);
  put('bootstrap.done', createHash('sha256').update(read(path('SHA256SUMS'))).digest('hex'));
  put('live', read(path('bootstrap.jsonl')));
  put('mode', 'unready');
  authorize('app');
  run('create app');
  assert.ok(!existsSync(path('authorized-stage')));
  assert.ok(calls().some(([argv]) => argv.at(-1).includes('.status.readyReplicas')));
  assert.ok(calls().every(([argv]) => argv[7] === 'get'));
});

test('collisions, rejected dry run and partial creation stop and burn permits', t => {
  const { path, run, put, authorize, calls } = setup(t);
  for (const mode of ['host', 'wildcard', 'default', 'name', 'instance', 'dry', 'fail']) {
    put('mode', mode);
    authorize('bootstrap');
    run('create bootstrap');
    assert.ok(!existsSync(path('authorized-stage')));
    assert.ok(!existsSync(path('bootstrap.done')));
    run('create bootstrap');
    assert.equal(read(path('live')).trim().split('\n').filter(Boolean).length, Number(mode === 'fail'));
  }
  assert.equal(calls().filter(([a]) => a.includes('create') && !a.includes('--dry-run=server')).length, 2);
});

test('isolated environment, fixed scope, dry run before exact creates, ordered stages', t => {
  const { path, run, authorize, calls } = setup(t);
  run('status', true);
  for (const stage of ['bootstrap', 'app', 'ingress']) {
    authorize(stage);
    assert.equal(run('dry-run ' + stage, true), 'Server dry-run complete');
    assert.ok(existsSync(path('authorized-stage')));
    assert.equal(run('create ' + stage, true), 'Stage created');
    run('create ' + stage);
    assert.ok(existsSync(path(stage + '.done')));
  }
  const writes = [];
  for (const [argv, env, cwd, bytes] of calls()) {
    assert.equal(cwd, '/');
    assert.equal(env.HOME, path('kubeconfig').slice(0, -11));
    assert.equal(env.PATH, '/usr/bin:/bin');
    for (const key of ['INJECT', 'KUBECONFIG', 'PYTHONPATH']) assert.ok(!(key in env));
    assert.deepEqual(argv.slice(0, 7), ['--kubeconfig', path('kubeconfig'), '--context',
      'mailbridge-production', '-n', 'mailbridge-mcp', '--request-timeout=20s']);
    if (argv[7] === 'get') {
      assert.match(argv[8], /^(networkpolicies.networking.k8s.io|persistentvolumeclaims|configmaps|services|deployments.apps|cronjobs.batch|ingresses.networking.k8s.io)$/);
      assert.match(argv.at(-1), /^go-template=/);
    } else {
      const dry = argv.includes('--dry-run=server');
      assert.deepEqual(argv.slice(7), ['create', '--validate=strict', ...(dry ? ['--dry-run=server'] : []), '-f', '-']);
      writes.push([dry, bytes]);
    }
  }
  const expected = ['bootstrap', 'app', 'ingress'].flatMap(stage => {
    const lines = read(path(stage + '.jsonl')).match(/.+\n/g);
    return [true, true, false].flatMap(dry => lines.map(line => [dry, line]));
  });
  assert.deepEqual(writes, expected);
});

test('sudoers enumerates only seven exact commands', () => {
  const rules = local('mailbridge.sudoers');
  assert.match(rules, /env_reset, !setenv/);
  assert.match(rules, /claude-ro ALL=\(root\) NOPASSWD: NOSETENV:/);
  assert.doesNotMatch(rules, /[*?\[\]]/);
  const commands = [...rules.split('NOSETENV:')[1].matchAll(/\/usr\/local\/sbin\/mailbridge-deploy ([a-z-]+(?: [a-z]+)?)/g)];
  assert.deepEqual(commands.map(match => match[1]), ['status', 'dry-run bootstrap', 'dry-run app',
    'dry-run ingress', 'create bootstrap', 'create app', 'create ingress']);
});
