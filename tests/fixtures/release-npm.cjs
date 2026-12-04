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
  case 'test':
    if (state.failTest) failure('ETEST', 'simulated preflight test failure');
    break;
  case 'init':
    if (!state.manualSmoke) failure('E400', 'unexpected npm init');
    break;
  case 'install': {
    if (!state.manualSmoke) failure('E400', 'unexpected npm install');
    const spec = args.find(arg => arg.startsWith('@switchbot/'));
    const index = spec.lastIndexOf('@');
    const name = spec.slice(0, index);
    const version = spec.slice(index + 1);
    const directory = path.join('node_modules', name);
    fs.mkdirSync(directory, { recursive: true });
    const manifest = { name, version };
    if (state.manualSmoke.peer !== undefined) {
      manifest.peerDependencies = { '@switchbot/openapi-cli': state.manualSmoke.peer };
    }
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
    if (name === '@switchbot/openapi-cli') {
      const bin = path.join('node_modules', '.bin', 'switchbot');
      fs.mkdirSync(path.dirname(bin));
      fs.writeFileSync(bin, '#!' + process.execPath + '\n'
        + 'const args = process.argv.slice(2);\n'
        + 'if (args[0] === "--version") console.log(' + JSON.stringify(version) + ');\n'
        + 'if (args[0] === "--help" && ' + Boolean(state.manualSmoke.failHelp) + ') process.exit(9);\n'
        + 'if (args[0] === "capabilities") console.log(' + JSON.stringify(JSON.stringify({
          data: state.manualSmoke.missingCommandMeta ? {} : { commandMeta: {} },
        })) + ');\n');
      fs.chmodSync(bin, 0o755);
    }
    break;
  }
  case 'view': {
    const item = state.registry[args[1]];
    if (!item) failure('E404', 'missing package');
    if (args.includes('dist-tags') && state.unreadableTags === args[1]) {
      failure('E503', 'simulated tag lookup failure');
    }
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
    const mode = state.promotionFailure?.spec === args[2] ? state.promotionFailure.mode : undefined;
    if (mode !== 'rejected' && mode !== 'stale-readback') state.tags[item.name][args[3]] = item.version;
    if (mode === 'unreadable') state.unreadableTags = args[2];
    save();
    if (mode === 'rejected' || mode === 'accepted-with-error') failure('E503', 'simulated promotion failure');
    break;
  }
  default:
    failure('E400', 'unexpected npm invocation: ' + args.join(' '));
}
