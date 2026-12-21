// Node 22+, no network, environment or cluster lookups. Emit a Kubernetes List.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const name = role => 'mailbridge-mcp-' + role;
const labels = role => ({ 'app.kubernetes.io/instance': 'mailbridge-mcp', 'app.kubernetes.io/component': role });
const selector = role => ({ matchLabels: labels(role) });
const host = 'mailbridge.outlog.eu';

function validate(input) {
  const part = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  const domain = new RegExp('^' + part + '(?:\\.' + part + ')*$');
  const label = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;
  function peer(p) {
    if (!p || Object.keys(p).sort().join() !== 'key,namespace,value' ||
        ![p.namespace, p.key, p.value].every(v => typeof v === 'string')) return false;
    const parts = p.key.split('/');
    return new RegExp('^' + part + '$').test(p.namespace) && label.test(p.value) &&
      label.test(parts.at(-1)) && (parts.length === 1 ||
        (parts.length === 2 && parts[0].length <= 253 && domain.test(parts[0])));
  }
  const digest = /^sha256:[a-f0-9]{64}$/;
  const size = /^[1-9][0-9]{0,4}Gi$/;
  const fields = { entrypoint: new RegExp('^' + part + '$'), app: digest, postgres: digest, valkey: digest,
    dataClass: domain, backupClass: domain, dataSize: size, backupSize: size };
  for (const [key, pattern] of Object.entries(fields)) {
    const v = input[key];
    if (typeof v !== 'string' || v.length > 253 || !pattern.test(v)) throw Error('Invalid ' + key);
  }
  if (!peer(input.traefik) || !peer(input.dns)) throw Error('Invalid peer');
  if (typeof input.privateRegistry !== 'boolean' || Object.keys(input).length !== Object.keys(fields).length + 3)
    throw Error('Check registry flag and input keys');
}

const env = (name, value) => ({ name, value });
const secret = (key, role, field = key) => ({
  name: key, valueFrom: { secretKeyRef: { name: name(role), key: field } }
});
const mount = (name, mountPath, readOnly = false) => ({ name, mountPath, readOnly });
const claim = role => ({ name: role, persistentVolumeClaim: { claimName: name(role) } });
const tmp = name => ({ name, emptyDir: { sizeLimit: '64Mi' } });
function container(role, image, memory, options) {
  return {
    name: name(role), image,
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] } },
    resources: { requests: { cpu: '50m', memory: role === 'app' ? '128Mi' : '64Mi' }, limits: { cpu: '1', memory } },
    ...options
  };
}
function pod(role, uid, main, volumes, options = {}) {
  return { metadata: { labels: labels(role) }, spec: {
    automountServiceAccountToken: false, enableServiceLinks: false,
    securityContext: { runAsNonRoot: true, runAsUser: uid, runAsGroup: uid,
      fsGroup: uid, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [main], volumes, ...options
  }};
}
function probes(check) {
  return {
    startupProbe: { ...check, periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 120 },
    readinessProbe: { ...check, periodSeconds: 5, timeoutSeconds: 3 },
    livenessProbe: { ...check, periodSeconds: 20, timeoutSeconds: 5, failureThreshold: 6 }
  };
}

const backup = `set -eu
exec 2>/dev/null
umask 077
cd /backup
archive="mailbridge-$(date -u +%Y%m%dT%H%M%SZ).dump"
trap 'rm -f .partial' EXIT
pg_dump -Fc -f .partial
pg_restore --file=/dev/null .partial
mv .partial "$archive"
# Keep the latest 14 successful dumps, even after long outages.
set -- mailbridge-????????T??????Z.dump
while [ "$#" -gt 14 ]; do
  rm -- "$1"
  shift
done`;

export function render(input) {
  validate(input);
  const items = [];
  function add(apiVersion, kind, role, spec, annotations) {
    items.push({ apiVersion, kind, metadata: { name: name(role), namespace: 'outlog',
      labels: labels(role), ...(annotations && { annotations }) }, spec });
  }
  function deploy(role, port, template) {
    add('v1', 'Service', role, { type: 'ClusterIP', selector: labels(role), ports: [{ port }] });
    add('apps/v1', 'Deployment', role, { replicas: 1, strategy: { type: 'Recreate' },
      selector: selector(role), template });
  }
  const local = role => ({ podSelector: selector(role) });
  const external = ({namespace, key, value}) => ({
    namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } },
    podSelector: { matchLabels: { [key]: value } }
  });
  const tcp = port => ({ protocol: 'TCP', port });
  const dns = { to: [external(input.dns)], ports: [tcp(53), { protocol: 'UDP', port: 53 }] };
  const db = { to: [local('postgres')], ports: [tcp(5432)] };
  function policy(role, ingress, egress) {
    add('networking.k8s.io/v1', 'NetworkPolicy', role,
      { ...local(role), policyTypes: ['Ingress', 'Egress'], ingress, egress });
  }
  policy('postgres', [{ from: [local('app'), local('backup')], ports: [tcp(5432)] }], []);
  policy('valkey', [{ from: [local('app')], ports: [tcp(6379)] }], []);
  policy('backup', [], [dns, db]);
  policy('app', [{ from: [external(input.traefik)], ports: [tcp(8080)] }], [
    dns, db, { to: [local('valkey')], ports: [tcp(6379)] },
    { to: [{ ipBlock: { cidr: '0.0.0.0/0', except: [
      '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
      '172.16.0.0/12', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/3'
    ] }}], ports: [tcp(443)] }
  ]);

  for (const role of ['data', 'backup']) {
    add('v1', 'PersistentVolumeClaim', role, { accessModes: ['ReadWriteOnce'],
      storageClassName: input[role + 'Class'], resources: { requests: { storage: input[role + 'Size'] } } });
  }
  const pg = 'docker.io/library/postgres@' + input.postgres;
  const password = secret('MAILBRIDGE_PASSWORD', 'postgres');
  // Executed by the official entrypoint only on an empty data directory.
  items.push({ apiVersion: 'v1', kind: 'ConfigMap',
    metadata: { namespace: 'outlog', name: name('bootstrap'), labels: labels('postgres') },
    data: { 'bootstrap.sql': String.raw`\getenv pass MAILBRIDGE_PASSWORD
CREATE ROLE mailbridge LOGIN PASSWORD :'pass';
ALTER DATABASE mailbridge OWNER TO mailbridge;
` } });
  deploy('postgres', 5432, pod('postgres', 999, container('postgres', pg, '768Mi', {
    args: ['postgres', '-c', 'log_statement=none', '-c', 'log_min_error_statement=panic',
      '-c', 'log_parameter_max_length_on_error=0'],
    env: [env('POSTGRES_DB', 'mailbridge'), env('PGDATA', '/var/lib/postgresql/data/pgdata'),
      secret('POSTGRES_PASSWORD', 'postgres'), password],
    volumeMounts: [mount('data', '/var/lib/postgresql/data'), mount('socket', '/var/run/postgresql'),
      mount('tmp', '/tmp'), mount('bootstrap', '/docker-entrypoint-initdb.d', true)],
    ...probes({ exec: { command: ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'mailbridge'] } })
  }), [claim('data'), tmp('socket'), tmp('tmp'), { name: 'bootstrap', configMap: { name: name('bootstrap') } }],
  { terminationGracePeriodSeconds: 90 }));

  const dump = container('backup', pg, '512Mi', {
    command: ['sh', '-ec', backup],
    env: [env('PGHOST', name('postgres')), env('PGDATABASE', 'mailbridge'), env('PGUSER', 'mailbridge'),
      secret('PGPASSWORD', 'postgres', 'MAILBRIDGE_PASSWORD'), env('LC_ALL', 'C')],
    volumeMounts: [mount('backup', '/backup'), mount('tmp', '/tmp')]
  });
  add('batch/v1', 'CronJob', 'backup', {
    schedule: '23 2 * * *', timeZone: 'Etc/UTC', concurrencyPolicy: 'Forbid',
    startingDeadlineSeconds: 3600, successfulJobsHistoryLimit: 2, failedJobsHistoryLimit: 3,
    jobTemplate: { spec: { backoffLimit: 1, activeDeadlineSeconds: 7200,
      template: pod('backup', 999, dump, [claim('backup'), tmp('tmp')], { restartPolicy: 'Never' }) } }
  });

  deploy('valkey', 6379, pod('valkey', 999, container('valkey',
    'docker.io/valkey/valkey@' + input.valkey, '256Mi', {
      command: ['valkey-server', '--aclfile', '/auth/users.acl', '--save', '', '--appendonly', 'no',
        '--maxmemory', '160mb', '--maxmemory-policy', 'noeviction'],
      volumeMounts: [mount('auth', '/auth', true), mount('data', '/data')],
      env: [secret('VALKEYCLI_AUTH', 'valkey')],
      ...probes({ exec: { command: ['sh', '-ec', `test -n "$VALKEYCLI_AUTH"
reply=$(REDISCLI_AUTH="$VALKEYCLI_AUTH" valkey-cli ping)
test "$reply" = PONG
unset REDISCLI_AUTH VALKEYCLI_AUTH
reply=$(valkey-cli ping)
case "$reply" in NOAUTH*) exit 0;; *) exit 1;; esac`] } })
    }), [{ name: 'auth', secret: { secretName: name('valkey'), defaultMode: 288,
      items: [{ key: 'users.acl', path: 'users.acl' }] } }, tmp('data')]));

  const app = 'ghcr.io/cirilm/mailbridge-mcp@' + input.app;
  const database = secret('DATABASE_URL', 'app');
  const migrate = container('migrate', app, '384Mi', {
    command: ['sh', '-ec', 'exec node dist/db/migrate.js >/dev/null 2>&1'], env: [database]
  });
  const disabled = ['SIGNUP', 'ORGANIZE', 'NOTIFICATIONS', 'GOOGLE_PUBSUB', 'MICROSOFT_WEBHOOK',
    'IMAP', 'OCR', 'ATTACHMENT_LINKS'];
  deploy('app', 8080, pod('app', 1000, container('app', app, '512Mi', {
    command: ['node', 'dist/index.js'],
    env: [env('AUTH_MODE', 'private'), env('PUBLIC_URL', 'https://' + host), env('PORT', '8080'),
      env('LOG_LEVEL', 'warn'), env('TELEGRAM_APPROVALS_ENABLED', 'true'),
      ...disabled.map(feature => env(feature + '_ENABLED', 'false')),
      database, secret('REDIS_URL', 'app'), secret('MASTER_KEY', 'master'),
      secret('TELEGRAM_BOT_TOKEN', 'telegram'), secret('TELEGRAM_WEBHOOK_SECRET', 'telegram'),
      secret('TELEGRAM_BOT_USERNAME', 'telegram')],
    ...probes({ httpGet: { path: '/healthz', port: 8080 } })
  }), [], { initContainers: [migrate],
    ...(input.privateRegistry && { imagePullSecrets: [{ name: name('registry') }] }) }));

  add('networking.k8s.io/v1', 'Ingress', 'webhook', {
    ingressClassName: 'traefik', tls: [{ hosts: [host], secretName: name('tls') }],
    rules: [{ host, http: { paths: [{ path: '/telegram/webhook', pathType: 'Exact',
      backend: { service: { name: name('app'), port: { number: 8080 } } } }] } }]
  }, { 'cert-manager.io/cluster-issuer': 'letsencrypt-prod',
    'traefik.ingress.kubernetes.io/router.entrypoints': input.entrypoint,
    'traefik.ingress.kubernetes.io/router.tls': 'true' });
  return { apiVersion: 'v1', kind: 'List', items };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(render(JSON.parse(readFileSync(process.argv[2], 'utf8'))), null, 2));
  } catch {
    console.error('Cannot render. Check the non-secret JSON inputs against deploy/README.md.');
    process.exitCode = 1;
  }
}
