const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.FIXTURE_NPM, 'utf8'));
const save = () => fs.writeFileSync(process.env.FIXTURE_NPM, JSON.stringify(state));
const flag = (name) => args[args.indexOf(name) + 1];
const digest = text => 'sha512-' + crypto.createHash('sha512').update(text).digest('base64');
const output = value => console.log(JSON.stringify(value));
function failure(code, message) {
  console.error('npm error code ' + code + '\n' + message);
  process.exit(1);
}

switch (args[0]) {
  case 'view': {
    const item = state.registry[args[1]];
    if (!item) failure('E404', 'missing package');
    const tags = state.tags[item.name] ?? {};
    const info = args.includes('dist-tags') ? tags
      : { name: item.name, version: item.version, dist: { integrity: item.integrity }, 'dist-tags': tags };
    output(state.viewArrays ? [info] : info);
    break;
  }
  case 'pack': {
    const registered = state.registry[args[1]];
    if (registered && state.unavailable === args[1]) failure('E404', 'tarball not downloadable');
    const entry = registered ?? state.source[args.includes('--workspace') ? flag('--workspace') : '@switchbot/openapi-cli'];
    if (!entry) failure('E400', 'unknown package fixture');
    const filename = entry.name.slice(1).replace('/', '-') + '-' + entry.version + '.tgz';
    fs.writeFileSync(path.join(flag('--pack-destination'), filename), entry.bytes);
    const record = { name: entry.name, version: entry.version, filename };
    output(state.viewArrays ? { [entry.name]: record } : [record]);
    break;
  }
  case 'publish': {
    const bytes = fs.readFileSync(args[1], 'utf8');
    const { name, version } = JSON.parse(bytes);
    const spec = name + '@' + version;
    state.writes.push({ type: 'publish', spec, file: args[1], integrity: digest(bytes), tag: flag('--tag') });
    save();
    if (state.failPublish === spec) failure('E403', 'simulated upload failure');
    state.registry[spec] = { name, version, bytes, integrity: digest(bytes) };
    state.tags[name] ??= {};
    state.tags[name][flag('--tag')] = version;
    save();
    break;
  }
  case 'dist-tag': {
    const item = state.registry[args[2]];
    if (args[1] !== 'add' || !item) failure('E400', 'invalid promotion request');
    state.writes.push({ type: 'promote', spec: args[2], tag: args[3] });
    state.tags[item.name][args[3]] = item.version;
    save();
    break;
  }
  default:
    failure('E400', 'unexpected npm invocation: ' + args.join(' '));
}
