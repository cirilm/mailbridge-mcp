// Offline only. Compare the entire object tree with a reviewed synthetic render.
import { deepStrictEqual, ok } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const fixture = new URL('./synthetic.json', import.meta.url);
const slug = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const dns = new RegExp('^' + slug + '$');
const domain = new RegExp('^' + slug + '(?:\\.' + slug + ')*$');
const label = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;

function checked(value, pattern) {
  ok(typeof value === 'string' && value.length <= 253 && pattern.test(value));
  return value;
}

function peer(source) {
  const namespace = checked(source.namespaceSelector.matchLabels['kubernetes.io/metadata.name'], dns);
  const [[key, value]] = Object.entries(source.podSelector.matchLabels);
  const parts = key.split('/');
  checked(parts.pop(), label);
  ok(parts.length <= 1);
  if (parts.length) checked(parts[0], domain);
  return {
    namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } },
    podSelector: { matchLabels: { [key]: checked(value, label) } }
  };
}

export function split(list) {
  const expected = JSON.parse(readFileSync(fixture, 'utf8'));
  const find = (tree, kind, role) => tree.items.find(item =>
    item.kind === kind && item.metadata.name === 'mailbridge-mcp-' + role).spec;
  const source = (kind, role) => find(list, kind, role);
  const target = (kind, role) => find(expected, kind, role);
  for (const role of ['data', 'backup']) {
    const pvc = source('PersistentVolumeClaim', role);
    const ref = target('PersistentVolumeClaim', role);
    ref.storageClassName = checked(pvc.storageClassName, domain);
    ref.resources.requests.storage = checked(pvc.resources.requests.storage, /^[1-9][0-9]{0,4}Gi$/);
  }
  for (const role of ['app', 'postgres', 'valkey']) {
    const pod = source('Deployment', role).template.spec;
    const ref = target('Deployment', role).template.spec;
    const image = pod.containers[0].image;
    const prefix = ref.containers[0].image.split('@')[0] + '@';
    ok(typeof image === 'string' && image.startsWith(prefix));
    checked(image.slice(prefix.length), /^sha256:[0-9a-f]{64}$/);
    ref.containers[0].image = image;
    if (role === 'app') {
      ref.initContainers[0].image = image;
      if (pod.imagePullSecrets) ref.imagePullSecrets = [{ name: 'mailbridge-mcp-registry' }];
    }
    if (role === 'postgres')
      target('CronJob', 'backup').jobTemplate.spec.template.spec.containers[0].image = image;
  }
  const policy = source('NetworkPolicy', 'app');
  target('NetworkPolicy', 'app').ingress[0].from = [peer(policy.ingress[0].from[0])];
  for (const role of ['app', 'backup'])
    target('NetworkPolicy', role).egress[0].to = [peer(policy.egress[0].to[0])];
  const entry = 'traefik.ingress.kubernetes.io/router.entrypoints';
  expected.items.at(-1).metadata.annotations[entry] = checked(list.items.at(-1).metadata.annotations[entry], dns);

  // Order matters too. No additional keys, annotations, containers or references.
  deepStrictEqual(list, expected);
  const stages = { bootstrap: [], app: [], ingress: [] };
  for (const item of list.items) {
    if (item.kind === 'Ingress') stages.ingress.push(item);
    else if (item.kind === 'CronJob' || item.metadata.name === 'mailbridge-mcp-app' &&
      ['Service', 'Deployment'].includes(item.kind)) stages.app.push(item);
    else stages.bootstrap.push(item);
  }
  deepStrictEqual(Object.values(stages).map(items => items.length), [11, 3, 1]);
  return stages;
}

export function publish(list, directory) {
  const stages = split(list);
  mkdirSync(directory, { mode: 0o700 });
  const write = (name, bytes) => writeFileSync(directory + '/' + name, bytes, { flag: 'wx', mode: 0o600 });
  const sums = Object.entries(stages).map(([stage, items]) => {
    const bytes = items.map(item => JSON.stringify(item) + '\n').join('');
    const file = stage + '.jsonl';
    write(file, bytes);
    return createHash('sha256').update(bytes).digest('hex') + '  ' + file + '\n';
  });
  write('SHA256SUMS', sums.join(''));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    ok(process.argv.length === 4);
    publish(JSON.parse(readFileSync(process.argv[2], 'utf8')), process.argv[3]);
  } catch {
    console.error('Split failed. Check the reviewed render and use a new output directory.');
    process.exitCode = 1;
  }
}
