import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { render } from '../render.mjs';

const namespace = 'mailbridge-mcp';
const router = 'traefik.ingress.kubernetes.io/router.';
const quotas = { QUOTA_PER_MINUTE: 60, PREAUTH_PER_MINUTE: 120, SIGNUP_PER_MINUTE: 10 };
const confirmations = ['realClientIp', 'noTrustedForwardedHeaders', 'safeAccessLogs'];
const tenant = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const excluded = ['00000000-0000-0000-0000-000000000000', '9188040d-6c67-4c5b-b112-36a304b66dad'];

function validate(input, host) {
  const keys = ['base', 'newApp', 'issuer', 'tenants', ...Object.keys(quotas), ...confirmations];
  if (Object.keys(input).length !== keys.length || keys.some(k => !Object.hasOwn(input, k)) ||
      confirmations.some(k => input[k] !== true)) throw Error('Invalid inputs or missing confirmation');
  if (typeof input.newApp !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.newApp) ||
      input.newApp === input.base.app) throw Error('Expected a new app digest');

  const { issuer, tenants } = input;
  if (typeof issuer !== 'string' || issuer.length > 512 ||
      !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(issuer))
    throw Error('Invalid issuer');
  const url = new URL(issuer);
  if (url.hostname.length > 253 || url.hostname === host || url.hostname.endsWith('.localhost') ||
      (issuer !== url.origin && issuer !== url.href)) throw Error('Expected a canonical external issuer');
  if (!Array.isArray(tenants) || tenants.length !== 1 || typeof tenants[0] !== 'string' ||
      !tenant.test(tenants[0]) || excluded.includes(tenants[0].toLowerCase())) throw Error('Invalid tenant');
  for (const [key, max] of Object.entries(quotas)) {
    if (!Number.isInteger(input[key]) || input[key] < 1 || input[key] > max) throw Error('Invalid ' + key);
  }
}

function publicEnv(current, input) {
  const settings = {
    AUTH_MODE: 'public', SQL_BEARER_ENABLED: 'false', READ_ONLY_MODE: 'true', TRUSTED_PROXY_HOPS: '1',
    RESTRICT_M365_MAILBOX_TENANTS: 'true', SIGNUP_ENABLED: 'true', GOOGLE_ELIGIBILITY: 'all',
    OIDC_PROVIDERS: 'google,microsoft', MICROSOFT_TENANTS: input.tenants[0], OIDC_ISSUER: input.issuer
  };
  for (const key of Object.keys(quotas)) settings[key] = String(input[key]);
  const env = current.filter(e => !Object.hasOwn(settings, e.name));
  for (const [name, value] of Object.entries(settings)) env.push({ name, value });
  for (const client of ['SIGNUP', 'GOOGLE', 'M365']) {
    for (const suffix of ['CLIENT_ID', 'CLIENT_SECRET']) {
      const name = client + '_' + suffix;
      env.push({ name, valueFrom: { secretKeyRef: { name: namespace + '-oauth', key: name } } });
    }
  }
  return env;
}

// Test the complete original env before replacing it, including order and Secret references.
function update(deployment, input) {
  const pod = deployment.spec.template.spec;
  const guards = { '/metadata/namespace': namespace, '/metadata/name': deployment.metadata.name };
  const changes = {};
  for (const key of ['containers', 'initContainers']) {
    const path = '/spec/template/spec/' + key + '/0/';
    const current = pod[key][0];
    guards[path + 'name'] = current.name;
    guards[path + 'image'] = current.image;
    guards[path + 'env'] = current.env;
    changes[path + 'image'] = 'ghcr.io/cirilm/mailbridge-mcp@' + input.newApp;
    if (key === 'containers') changes[path + 'env'] = publicEnv(current.env, input);
  }
  const ops = (op, fields) => Object.entries(fields).map(([path, value]) => ({ op, path, value }));
  return [...ops('test', guards), ...ops('replace', changes)];
}

const metadata = '/.well-known/oauth-protected-resource';
const groups = {
  mcp: { paths: ['/mcp'], average: 60, burst: 10, amount: 8 },
  discovery: { paths: [metadata, metadata + '/mcp'], average: 30, burst: 5, amount: 4, bytes: 1024 },
  signup: { paths: ['/signup/start', '/signup/callback'], average: 10, burst: 3, amount: 2, bytes: 1024 },
  oauth: { paths: ['gmail', 'm365'].flatMap(provider =>
    ['start', 'launch', 'callback'].map(step => '/oauth/' + provider + '/' + step)),
    average: 20, burst: 6, amount: 4, bytes: 4096 }
};

export function renderPublic(input) {
  const { items } = render(input.base);
  const app = items.find(i => i.kind === 'Deployment' && i.metadata.name === namespace + '-app');
  const webhook = items.find(i => i.kind === 'Ingress' && i.metadata.name === namespace + '-webhook');
  const { host, http } = webhook.spec.rules[0];
  validate(input, host);
  const additions = { apiVersion: 'v1', kind: 'List', items: [] };
  for (const [group, { paths, average, burst, amount, bytes }] of Object.entries(groups)) {
    const name = namespace + '-public-' + group;
    const labels = { 'app.kubernetes.io/instance': namespace, 'app.kubernetes.io/component': 'public-' + group };
    const sourceCriterion = { ipStrategy: {} };
    const limits = {
      rate: { rateLimit: { average, burst, period: '1m', sourceCriterion } },
      concurrent: { inFlightReq: { amount, sourceCriterion } }
    };
    // Buffering also delays streaming responses. The app caps MCP request bodies.
    if (bytes !== undefined) limits.body = { buffering: { maxRequestBodyBytes: bytes } };
    const chain = [];
    for (const [suffix, spec] of Object.entries(limits)) {
      const id = name + '-' + suffix;
      additions.items.push({ apiVersion: 'traefik.io/v1alpha1', kind: 'Middleware',
        metadata: { namespace, name: id, labels }, spec });
      chain.push(namespace + '-' + id + '@kubernetescrd');
    }
    const annotations = {
      [router + 'entrypoints']: input.base.entrypoint,
      [router + 'tls']: 'true',
      [router + 'middlewares']: chain.join(',')
    };
    additions.items.push({ apiVersion: webhook.apiVersion, kind: 'Ingress',
      metadata: { namespace, name, labels, annotations },
      spec: { ingressClassName: webhook.spec.ingressClassName, tls: webhook.spec.tls,
        rules: [{ host, http: { paths: paths.map(path => ({ path, pathType: 'Exact', backend: http.paths[0].backend })) } }] }
    });
  }
  return { patch: update(app, input), additions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , file, output] = process.argv;
    if (process.argv.length !== 4 || !['patch', 'additions'].includes(output)) throw Error();
    console.log(JSON.stringify(renderPublic(JSON.parse(readFileSync(file, 'utf8')))[output], null, 2));
  } catch {
    console.error('Cannot render. Check the non-secret inputs and output selector in deploy/public/README.md.');
    process.exitCode = 1;
  }
}
