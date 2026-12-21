import { test } from 'vitest';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config.ts';
import { render } from '../render.mjs';
import { renderPublic } from './render.mjs';

const digest = c => 'sha256:' + c.repeat(64);
const input = {
  base: {
    app: digest('a'), postgres: digest('b'), valkey: digest('c'), entrypoint: 'tls-test',
    traefik: { namespace: 'edge-test', key: 'app', value: 'router' },
    dns: { namespace: 'dns-test', key: 'app', value: 'resolver' }, privateRegistry: true
  },
  newApp: digest('d'), issuer: 'https://identity.example.test/realm',
  tenants: ['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
  realClientIp: true, noTrustedForwardedHeaders: true, safeAccessLogs: true,
  QUOTA_PER_MINUTE: 30, PREAUTH_PER_MINUTE: 90, SIGNUP_PER_MINUTE: 5
};
const baseline = render(input.base);
const app = baseline.items.find(i => i.kind === 'Deployment' && i.metadata.name === 'mailbridge-mcp-app');
const { patch, additions } = JSON.parse(JSON.stringify(renderPublic(input)));

function apply(deployment) {
  const copy = structuredClone(deployment);
  for (const { op, path, value } of patch) {
    const keys = path.slice(1).split('/');
    const key = keys.pop();
    const parent = keys.reduce((obj, k) => obj[k], copy);
    if (op === 'test') assert.deepEqual(parent[key], value);
    else {
      assert.equal(op, 'replace');
      parent[key] = value;
    }
  }
  return copy;
}

test('guard the private deployment and leave unrelated configuration intact', () => {
  assert.deepEqual(render(input.base), baseline);
  assert.deepEqual(baseline.items.filter(i => i.kind === 'Ingress').flatMap(i =>
    i.spec.rules[0].http.paths.map(p => p.path)), ['/telegram/webhook']);
  const expected = structuredClone(app);
  const pod = expected.spec.template.spec;
  const env = pod.containers[0].env;
  assert.equal(env.find(e => e.name === 'AUTH_MODE').value, 'private');
  for (const container of [...pod.containers, ...pod.initContainers]) {
    for (const key of ['image', 'name', 'env']) {
      const old = container[key];
      container[key] = 'drift';
      assert.throws(() => apply(expected));
      container[key] = old;
    }
  }
  for (const key of ['name', 'namespace']) assert.throws(() =>
    apply({ ...app, metadata: { ...app.metadata, [key]: 'other' } }));
  for (const c of [...pod.containers, ...pod.initContainers]) c.image = 'ghcr.io/cirilm/mailbridge-mcp@' + input.newApp;
  const updated = apply(app);
  const next = updated.spec.template.spec.containers[0].env;
  for (const entry of env.filter(e => !['AUTH_MODE', 'SIGNUP_ENABLED'].includes(e.name)))
    assert.deepEqual(next.find(e => e.name === entry.name), entry);
  pod.containers[0].env = next;
  assert.deepEqual(updated, expected);
  assert.throws(() => apply(updated));
});

test('public config contract with synthetic client credentials', () => {
  const env = apply(app).spec.template.spec.containers[0].env;
  const oauth = ['SIGNUP', 'GOOGLE', 'M365'].flatMap(p => [p + '_CLIENT_ID', p + '_CLIENT_SECRET']);
  for (const name of oauth) assert.deepEqual(env.find(e => e.name === name),
    { name, valueFrom: { secretKeyRef: { name: 'mailbridge-mcp-oauth', key: name } } });
  const synthetic = {
    TELEGRAM_BOT_TOKEN: '1:' + 'x'.repeat(32), TELEGRAM_WEBHOOK_SECRET: 'y'.repeat(32),
    MASTER_KEY: Buffer.alloc(32).toString('base64')
  };
  const values = Object.fromEntries(env.map(e => [e.name, e.value ?? synthetic[e.name] ?? 'synthetic']));
  assert.equal(Object.keys(values).length, env.length);
  const config = loadConfig(values);
  const pending = { READ_ONLY_MODE: 'true', TRUSTED_PROXY_HOPS: '1', RESTRICT_M365_MAILBOX_TENANTS: 'true' };
  const required = {
    AUTH_MODE: 'public', SQL_BEARER_ENABLED: 'false', SIGNUP_ENABLED: 'true', GOOGLE_ELIGIBILITY: 'all',
    OIDC_PROVIDERS: 'google,microsoft', OIDC_ISSUER: input.issuer, MICROSOFT_TENANTS: input.tenants.join(','),
    QUOTA_PER_MINUTE: '30', PREAUTH_PER_MINUTE: '90', SIGNUP_PER_MINUTE: '5'
  };
  for (const [k, v] of Object.entries({ ...required, ...pending })) assert.equal(values[k], v);
  // The private base predates all three guards. Once integrated require the complete set.
  const integrated = Object.keys(pending).some(k => k in config);
  for (const [k, v] of Object.entries(values)) {
    if (!integrated && Object.hasOwn(pending, k)) continue;
    assert.equal(String(config[k]), v, k);
  }
});

test('four exact route groups with isolated rate, concurrency and body limits', () => {
  const groups = {
    mcp: ['/mcp'],
    discovery: ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
    signup: ['/signup/start', '/signup/callback'],
    oauth: ['/oauth/gmail/start', '/oauth/gmail/launch', '/oauth/gmail/callback',
      '/oauth/m365/start', '/oauth/m365/launch', '/oauth/m365/callback']
  };
  const { items } = additions;
  assert.equal(items.length, 16);
  assert.equal(new Set(items.map(i => i.metadata.name)).size, 16);
  for (const i of items) assert.equal(i.metadata.namespace, 'mailbridge-mcp');
  const webhook = baseline.items.find(i => i.kind === 'Ingress');
  for (const [group, paths] of Object.entries(groups)) {
    const name = 'mailbridge-mcp-public-' + group;
    const ingress = items.find(i => i.kind === 'Ingress' && i.metadata.name === name);
    const expected = structuredClone(webhook.spec);
    expected.rules[0].http.paths = paths.map(path => ({ ...webhook.spec.rules[0].http.paths[0], path }));
    assert.deepEqual(ingress.spec, expected);
    const chain = ['rate', 'concurrent', 'body'].map(s => name + '-' + s);
    assert.deepEqual(ingress.metadata.annotations, {
      'traefik.ingress.kubernetes.io/router.tls': 'true',
      'traefik.ingress.kubernetes.io/router.entrypoints': input.base.entrypoint,
      'traefik.ingress.kubernetes.io/router.middlewares': chain.map(n => 'mailbridge-mcp-' + n + '@kubernetescrd').join(',')
    });
    const [rate, concurrent, body] = chain.map(n => items.find(i =>
      i.kind === 'Middleware' && i.apiVersion === 'traefik.io/v1alpha1' && i.metadata.name === n).spec);
    assert.deepEqual(Object.keys(rate.rateLimit).sort(), ['average', 'burst', 'period']);
    assert.equal(rate.rateLimit.period, '1m');
    assert.ok(rate.rateLimit.average > 0 && rate.rateLimit.burst > 0);
    assert.ok(concurrent.inFlightReq.amount > 0 && body.buffering.maxRequestBodyBytes > 0);
  }
});

test('reject unsafe or ambiguous inputs', () => {
  const reject = changes => assert.throws(() => renderPublic({ ...input, ...changes }));
  for (const k of Object.keys(input)) reject({ [k]: undefined });
  for (const k of ['realClientIp', 'noTrustedForwardedHeaders', 'safeAccessLogs'])
    for (const value of [false, 'true', 1]) reject({ [k]: value });
  for (const k of ['issuerSecret', 'SIGNUP_CLIENT_ID', 'namespace', 'paths', 'scopes']) reject({ [k]: 'extra' });
  reject({ base: { ...input.base, extra: true } });
  for (const newApp of ['latest', input.base.app, digest('z'), [digest('d')]]) reject({ newApp });
  for (const issuer of ['http://id.test', 'https://mailbridge.outlog.eu/realm', 'https://MAILBRIDGE.outlog.eu.',
    'https://id.test@issuer.test', 'https://id.test?x', 'https://id.test/#x', 'https://id.test/../realm',
    'https://localhost', 'https://127.0.0.1', 'https://id.test\\foo', 'https://id.test:443']) reject({ issuer });
  for (const tenants of [[], ['common'], [input.tenants[0], input.tenants[0].toUpperCase()],
    ['00000000-0000-0000-0000-000000000000'], ['9188040D-6C67-4C5B-B112-36A304B66DAD']]) reject({ tenants });
  for (const [k, max] of Object.entries({ QUOTA_PER_MINUTE: 60, PREAUTH_PER_MINUTE: 120, SIGNUP_PER_MINUTE: 10 }))
    for (const n of [0, -1, 0.1, '1', max + 1]) reject({ [k]: n });
});
