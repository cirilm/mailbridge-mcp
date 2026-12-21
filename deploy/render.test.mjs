import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { render } from './render.mjs';

const digest = c => 'sha256:' + c.repeat(64);
const input = {
  entrypoint: 'tls-test', app: digest('a'), postgres: digest('b'), valkey: digest('c'),
  traefik: { namespace: 'edge-test', key: 'example.org/name', value: 'router' },
  dns: { namespace: 'dns-test', key: 'app', value: 'resolver' }, privateRegistry: true
};
const { items } = JSON.parse(JSON.stringify(render(input)));
const get = (kind, role) => items.find(i => i.kind === kind && i.metadata.name === 'mailbridge-mcp-' + role).spec;
const app = get('Deployment', 'app').template.spec;
const cron = get('CronJob', 'backup');

test('reject incomplete, ambiguous or unsafe inputs', () => {
  for (const key of Object.keys(input)) assert.throws(() => render({ ...input, [key]: undefined }));
  for (const patch of [{ app: 'latest' }, { postgres: 'other@' + input.postgres }, { valkey: digest('G') },
    { dataSize: '1Gi' }, { backupSize: '9Gi' }, { backupClass: 'backup' }, { dataClass: 'data' }, { extra: true }, { entrypoint: 'a,b' },
    { privateRegistry: 'false' }, { traefik: {} }, { dns: { ...input.dns, key: 'a/b/c' } },
    { traefik: { ...input.traefik, namespace: '*' } }]) assert.throws(() => render({ ...input, ...patch }));
  assert.ok(!JSON.stringify(render({ ...input, privateRegistry: false })).includes('imagePullSecrets'));
});

test('project scope, matching selectors and restricted pod settings', () => {
  assert.equal(items.length, 15);
  for (const {kind, metadata, spec} of items) {
    assert.ok(['Service','Deployment','NetworkPolicy','CronJob','Ingress','PersistentVolumeClaim','ConfigMap'].includes(kind));
    assert.equal(metadata.namespace, 'mailbridge-mcp');
    assert.match(metadata.name, /^mailbridge-mcp-/);
    if (kind === 'Service') assert.equal(spec.type, 'ClusterIP');
    if (!['Deployment', 'CronJob'].includes(kind)) continue;
    const role = metadata.name.slice('mailbridge-mcp-'.length);
    const template = kind === 'CronJob' ? spec.jobTemplate.spec.template : spec.template;
    const labels = template.metadata.labels;
    assert.equal(labels['app.kubernetes.io/instance'], 'mailbridge-mcp');
    assert.equal(labels['app.kubernetes.io/component'], role);
    const policy = get('NetworkPolicy', role);
    assert.deepEqual(policy.podSelector.matchLabels, labels);
    assert.deepEqual(policy.policyTypes, ['Ingress','Egress']);
    if (kind === 'Deployment') {
      assert.equal(spec.replicas, 1);
      assert.equal(spec.strategy.type, 'Recreate');
      assert.deepEqual(spec.selector.matchLabels, labels);
      assert.deepEqual(get('Service', role).selector, labels);
    }
    const p = template.spec;
    assert.equal(p.automountServiceAccountToken, false);
    for (const k of ['hostPID','hostIPC','hostNetwork']) assert.ok(!p[k]);
    const sc = p.securityContext;
    assert.equal(sc.runAsNonRoot, true);
    assert.ok(Number.isInteger(sc.runAsUser) && sc.runAsUser > 0 && sc.runAsGroup > 0);
    assert.equal(sc.seccompProfile.type, 'RuntimeDefault');
    for (const v of p.volumes) assert.ok(Object.keys(v).every(k =>
      ['name','configMap','secret','emptyDir','persistentVolumeClaim'].includes(k)));
    for (const c of [...p.containers, ...p.initContainers || []]) {
      assert.deepEqual(c.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
        capabilities: {drop:['ALL']} });
      assert.match(c.image, /@sha256:[a-f0-9]{64}$/);
      assert.ok(c.resources.limits.cpu && c.resources.limits.memory);
      if (kind === 'Deployment' && p.containers.includes(c))
        assert.ok(c.readinessProbe && c.livenessProbe && c.startupProbe);
    }
  }
});

test('only exact TLS webhook, isolated dependencies and explicit peers', () => {
  const annotations = items.find(i=>i.kind==='Ingress').metadata.annotations;
  assert.equal(annotations['traefik.ingress.kubernetes.io/router.entrypoints'],'tls-test');
  assert.equal(annotations['traefik.ingress.kubernetes.io/router.tls'],'true');
  assert.equal(annotations['cert-manager.io/cluster-issuer'],'letsencrypt-prod');
  const ingress = get('Ingress','webhook');
  assert.equal(ingress.ingressClassName, 'traefik');
  assert.equal(ingress.rules.length, 1);
  assert.equal(ingress.rules[0].host, 'mailbridge.outlog.eu');
  assert.deepEqual(ingress.tls[0].hosts, [ingress.rules[0].host]);
  assert.deepEqual(ingress.rules[0].http.paths, [{path:'/telegram/webhook', pathType:'Exact',
    backend:{service:{name:'mailbridge-mcp-app',port:{number:8080}}}}]);
  const policy = role => get('NetworkPolicy',role);
  assert.deepEqual(policy('app').ingress, [{from:[{namespaceSelector:{matchLabels:{
    'kubernetes.io/metadata.name':'edge-test'}},podSelector:{matchLabels:{'example.org/name':'router'}}}],
    ports:[{protocol:'TCP',port:8080}]}]);
  for (const role of ['app','backup']) {
    assert.deepEqual(policy(role).egress.map(r=>r.ports.map(p=>p.port)),
      role === 'app' ? [[53,53],[5432],[6379],[443]] : [[53,53],[5432]]);
    assert.equal(policy(role).egress[0].to[0].podSelector.matchLabels.app,'resolver');
  }
  assert.deepEqual(policy('backup').ingress, []);
  for (const role of ['postgres','valkey']) {
    assert.deepEqual(policy(role).egress, []);
    assert.deepEqual(policy(role).ingress[0].from, (role === 'postgres' ? ['app','backup'] : ['app'])
      .map(r=>({podSelector:policy(r).podSelector})));
  }
});

test('compiled migration, private runtime and credential separation', () => {
  const [init] = app.initContainers;
  assert.equal(init.image, 'ghcr.io/cirilm/mailbridge-mcp@' + input.app);
  assert.equal(init.image, app.containers[0].image);
  assert.match(init.command[2], /node dist\/db\/migrate\.js/);
  assert.deepEqual(init.env.map(e=>e.name), ['DATABASE_URL']);
  const vars = Object.fromEntries(app.containers[0].env.map(e=>[e.name,e.value ?? e.valueFrom.secretKeyRef.name]));
  const config = loadConfig({ ...vars, TELEGRAM_BOT_TOKEN: '1:' + 'x'.repeat(32),
    TELEGRAM_WEBHOOK_SECRET: 'y'.repeat(32), TELEGRAM_BOT_USERNAME: 'test_bot' });
  assert.equal(config.AUTH_MODE,'private');
  assert.equal(vars.MASTER_KEY,'mailbridge-mcp-master');
  assert.equal(vars.TELEGRAM_APPROVALS_ENABLED,'true');
  assert.deepEqual(Object.keys(vars).filter(k=>vars[k]==='true'), ['TELEGRAM_APPROVALS_ENABLED']);
  assert.equal(app.containers[0].readinessProbe.httpGet.path,'/healthz');
  assert.equal(cron.concurrencyPolicy,'Forbid');
  assert.equal(cron.jobTemplate.spec.template.spec.volumes[0].persistentVolumeClaim.claimName,'mailbridge-mcp-backup');
  assert.equal(get('Deployment','postgres').template.spec.volumes[0].persistentVolumeClaim.claimName,'mailbridge-mcp-data');
});

test('fixed storage bindings and PostgreSQL WAL settings', () => {
  for (const [role, storage] of [['data', '1Gi'], ['backup', '9Gi']]) {
    const name = 'mailbridge-mcp-' + role;
    assert.deepEqual(get('PersistentVolumeClaim', role), {
      accessModes: ['ReadWriteOnce'], volumeName: name, storageClassName: name,
      resources: { requests: { storage } }
    });
  }
  const args = get('Deployment', 'postgres').template.spec.containers[0].args;
  assert.deepEqual(args.slice(-4), ['-c', 'max_wal_size=256MB', '-c', 'min_wal_size=64MB']);
});

test('failed archive check preserves all dumps, success prunes oldest only', () => {
  const dir = mkdtempSync(join(tmpdir(),'mailbridge-mcp-'));
  try {
    const script = cron.jobTemplate.spec.template.spec.containers[0].command[2].replace('cd /backup','cd "$PWD"');
    const run = () => execFileSync('sh',['-ec',script],{cwd:dir,env:{PATH:dir+':/usr/bin:/bin'}});
    const stub = (name, body) => writeFileSync(join(dir,name),'#!/bin/sh\n'+body,{mode:0o700});
    stub('pg_dump','touch .partial');
    stub('pg_restore','exit 1');
    const dumps = () => readdirSync(dir).filter(n=>n.endsWith('.dump')).sort();
    for(let i=10;i<17;i++) stub('mailbridge-200001'+i+'T000000Z.dump','');
    const before = dumps();
    assert.throws(run);
    assert.deepEqual(dumps(),before);
    assert.ok(!readdirSync(dir).includes('.partial'));
    stub('pg_restore','exit 0');
    run();
    assert.equal(dumps().length,7);
    assert.deepEqual(dumps().slice(0,-1),before.slice(1));
  } finally { rmSync(dir,{recursive:true}); }
});

test('memory requests cover the app separately from migration and dependencies', () => {
  assert.equal(app.containers[0].resources.requests.memory, '128Mi');
  const others = [...app.initContainers, ...cron.jobTemplate.spec.template.spec.containers,
    ...['postgres', 'valkey'].flatMap(role => get('Deployment', role).template.spec.containers)];
  for (const c of others) assert.equal(c.resources.requests.memory, '64Mi');
});

test('Valkey probes scope CLI credentials to the first ping and fail closed', () => {
  const cache = get('Deployment', 'valkey').template.spec.containers[0];
  assert.deepEqual(cache.env, [{ name: 'VALKEYCLI_AUTH', valueFrom: {
    secretKeyRef: { name: 'mailbridge-mcp-valkey', key: 'VALKEYCLI_AUTH' }
  }}]);
  const command = cache.readinessProbe.exec.command;
  assert.deepEqual(cache.livenessProbe.exec.command, command);
  assert.deepEqual(cache.startupProbe.exec.command, command);
  const dir = mkdtempSync(join(tmpdir(), 'mailbridge-mcp-'));
  try {
    writeFileSync(join(dir, 'valkey-cli'), `#!/bin/sh
set -e
test "$#" = 1 && test "$1" = ping || exit 2
if test ! -f first; then
  test "$REDISCLI_AUTH" = "$EXPECTED"
  test "$VALKEYCLI_AUTH" = "$EXPECTED"
  : > first
  echo "$AUTH_REPLY"
  exit "$AUTH_STATUS"
fi
test "\${REDISCLI_AUTH+set}\${VALKEYCLI_AUTH+set}" = ""
echo "$ANON_REPLY"
exit "$ANON_STATUS"
`, { mode: 0o700 });
    const run = overrides => {
      rmSync(join(dir, 'first'), { force: true });
      execFileSync(command[0], command.slice(1), { cwd: dir, env: {
        PATH: dir + ':/usr/bin:/bin', EXPECTED: 'synthetic input', VALKEYCLI_AUTH: 'synthetic input',
        REDISCLI_AUTH: 'stale', AUTH_REPLY: 'PONG', ANON_REPLY: 'NOAUTH Authentication required.',
        AUTH_STATUS: '0', ANON_STATUS: '0', ...overrides
      }});
    };
    run({});
    for (const failure of [{ AUTH_REPLY: 'NOAUTH' }, { ANON_REPLY: 'PONG' }, { ANON_REPLY: '' },
      { AUTH_STATUS: '1' }, { ANON_STATUS: '1' }, { VALKEYCLI_AUTH: '' }]) {
      assert.throws(() => run(failure));
    }
  } finally { rmSync(dir, { recursive: true }); }
});
