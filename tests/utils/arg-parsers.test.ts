import { describe, it, expect } from 'vitest';
import { InvalidArgumentError } from 'commander';
import { buildProgram } from '../../src/program-builder.js';
import { intArg, durationArg, stringArg, profileArg, configArg, enumArg, dateArg, weekArg, isLongISOYear } from '../../src/utils/arg-parsers.js';

describe('intArg', () => {
  const parse = intArg('--max');

  it('accepts a plain positive integer', () => {
    expect(parse('5')).toBe('5');
    expect(parse('30000')).toBe('30000');
    expect(parse('0')).toBe('0');
  });

  it('rejects flag-like tokens but not pure negative integers', () => {
    // Bare negative integers fall through to min/max so the error classifies
    // as a range error instead of "requires a numeric value".
    expect(parse('-5')).toBe('-5');
    expect(() => parse('--help')).toThrow(InvalidArgumentError);
    expect(() => parse('--help')).toThrow(/requires a numeric value/);
    expect(() => parse('-x')).toThrow(/requires a numeric value/);
  });

  it('rejects non-numeric strings', () => {
    expect(() => parse('abc')).toThrow(/must be an integer/);
    expect(() => parse('5.5')).toThrow(/must be an integer/);
    expect(() => parse('1e2abc')).toThrow(/must be an integer/);
  });

  it('enforces min / max bounds when provided', () => {
    const bounded = intArg('--port', { min: 1, max: 65535 });
    expect(bounded('8080')).toBe('8080');
    expect(() => bounded('0')).toThrow(/>= 1/);
    expect(() => bounded('70000')).toThrow(/<= 65535/);
  });

  it('reports negative values as a range error (not flag-like) when min is set', () => {
    const bounded = intArg('--max', { min: 1 });
    expect(() => bounded('-1')).toThrow(/>= 1/);
    expect(() => bounded('-100')).toThrow(/>= 1/);
  });

  it('rejects values that look like subcommand names', () => {
    // `switchbot --timeout devices list` — Commander would normally swallow
    // "devices" as the --timeout value; argParser must catch it.
    expect(() => parse('devices')).toThrow(/must be an integer/);
  });
});

describe('durationArg', () => {
  const parse = durationArg('--interval');

  it('accepts valid durations', () => {
    expect(parse('30s')).toBe('30s');
    expect(parse('500ms')).toBe('500ms');
    expect(parse('1m')).toBe('1m');
    expect(parse('1h')).toBe('1h');
    expect(parse('1d')).toBe('1d');
    expect(parse('2w')).toBe('2w');
    expect(parse('1000')).toBe('1000'); // bare ms
  });

  it('rejects values starting with "-"', () => {
    expect(() => parse('--help')).toThrow(/requires a duration value/);
    expect(() => parse('-5s')).toThrow(/requires a duration value/);
  });

  it('rejects malformed durations', () => {
    expect(() => parse('abc')).toThrow(/must look like/);
    expect(() => parse('devices')).toThrow(/must look like/);
  });

  it('rejects unsupported units (y, month, week) with helpful hint', () => {
    expect(() => parse('1y')).toThrow(/ms, s, m, h, d, w/);
    expect(() => parse('1year')).toThrow(/ms, s, m, h, d, w/);
    expect(() => parse('1month')).toThrow(/must look like/);
  });
});

describe('stringArg', () => {
  const parse = stringArg('--profile');

  it('accepts normal strings', () => {
    expect(parse('home')).toBe('home');
    expect(parse('my-profile_2')).toBe('my-profile_2');
  });

  it('allows a single-dash value (ambiguous, leave to caller)', () => {
    expect(parse('-single-dash')).toBe('-single-dash');
  });

  it('rejects values that start with "--"', () => {
    expect(() => parse('--help')).toThrow(InvalidArgumentError);
    expect(() => parse('--help')).toThrow(/looks like another option/);
    expect(() => parse('--whatever')).toThrow(/looks like another option/);
  });

  it('rejects values in the disallow list (e.g. subcommand names)', () => {
    // `switchbot --profile devices list` — "devices" is a subcommand name; we
    // want a clearer error than the default "unknown command 'list'".
    const parseWithDisallow = stringArg('--profile', { disallow: ['devices', 'scenes'] });
    expect(() => parseWithDisallow('devices')).toThrow(/subcommand name/);
    expect(() => parseWithDisallow('scenes')).toThrow(/subcommand name/);
    expect(parseWithDisallow('home')).toBe('home');
  });
});

describe('credential targets', () => {
  const commands = buildProgram().commands.flatMap(command => [command.name(), ...command.aliases()]);

  it.each(commands)('rejects the root command %s as a profile or config value', name => {
    expect(() => profileArg(name)).toThrow(/--profile requires a value, not a subcommand name/);
    expect(() => configArg(name)).toThrow(/--config requires a value, not a subcommand name/);
  });

  it.each(['auth', 'policy', 'rules'])('keeps %s usable as a field name and an audit file', value => {
    const program = buildProgram();
    program.exitOverride();
    program.parseOptions([`--audit-log-path=${value}`, '--fields', value]);
    expect(program.opts()).toMatchObject({ auditLogPath: value, fields: value });
  });

  it('only reserves exact root command tokens', () => {
    expect(profileArg('Auth')).toBe('Auth');
    expect(profileArg('list')).toBe('list');
    expect(configArg('./rules')).toBe('./rules');
  });
});

describe('enumArg', () => {
  const parse = enumArg('--format', ['table', 'json', 'jsonl']);

  it('accepts values in the allowed set', () => {
    expect(parse('table')).toBe('table');
    expect(parse('json')).toBe('json');
  });

  it('rejects values not in the allowed set', () => {
    expect(() => parse('xml')).toThrow(/must be one of: table, json, jsonl/);
    expect(() => parse('--help')).toThrow(/must be one of/);
  });
});

describe('dateArg', () => {
  const parse = dateArg('--date');

  it('accepts valid YYYY-MM-DD dates', () => {
    expect(parse('2026-06-13')).toBe('2026-06-13');
    expect(parse('2026-01-01')).toBe('2026-01-01');
    expect(parse('2026-12-31')).toBe('2026-12-31');
  });

  it('rejects dates with wrong separator', () => {
    expect(() => parse('2026/06/13')).toThrow(InvalidArgumentError);
    expect(() => parse('2026/06/13')).toThrow(/YYYY-MM-DD/);
  });

  it('rejects American date format', () => {
    expect(() => parse('06-13-2026')).toThrow(/YYYY-MM-DD/);
  });

  it('rejects impossible calendar dates', () => {
    expect(() => parse('2026-02-30')).toThrow(/calendar date/);
    expect(() => parse('2026-13-01')).toThrow(/calendar date/);
  });

  it('rejects flag-like tokens', () => {
    expect(() => parse('--help')).toThrow(/YYYY-MM-DD/);
  });
});

describe('weekArg', () => {
  const parse = weekArg('--week');

  it('accepts valid ISO week strings W01-W52', () => {
    expect(parse('2026-W23')).toBe('2026-W23');
    expect(parse('2026-W01')).toBe('2026-W01');
    expect(parse('2026-W09')).toBe('2026-W09');
  });

  it('accepts W53 for long ISO years (Jan 1 on Thursday)', () => {
    // 2026: Jan 1 is Thursday → long year
    expect(parse('2026-W53')).toBe('2026-W53');
    // 2015: Jan 1 is Thursday → long year
    expect(parse('2015-W53')).toBe('2015-W53');
  });

  it('rejects W53 for short ISO years', () => {
    // 2027: Jan 1 is Friday → short year
    expect(() => parse('2027-W53')).toThrow(InvalidArgumentError);
    expect(() => parse('2027-W53')).toThrow(/only has 52 ISO weeks/);
    // 2024: Jan 1 is Monday → short year
    expect(() => parse('2024-W53')).toThrow(/only has 52 ISO weeks/);
  });

  it('rejects W00 (week 0 does not exist)', () => {
    expect(() => parse('2026-W00')).toThrow(InvalidArgumentError);
    expect(() => parse('2026-W00')).toThrow(/YYYY-Www/);
  });

  it('rejects W54 and above', () => {
    expect(() => parse('2026-W54')).toThrow(/YYYY-Www/);
    expect(() => parse('2026-W99')).toThrow(/YYYY-Www/);
  });

  it('rejects missing dash between year and W', () => {
    expect(() => parse('2026W23')).toThrow(/YYYY-Www/);
  });

  it('rejects 2-digit years', () => {
    expect(() => parse('26-W23')).toThrow(/YYYY-Www/);
  });

  it('rejects single-digit week', () => {
    expect(() => parse('2026-W5')).toThrow(/YYYY-Www/);
  });
});

describe('isLongISOYear', () => {
  it('returns true for years where Jan 1 is Thursday', () => {
    expect(isLongISOYear(2026)).toBe(true); // Jan 1 Thu
    expect(isLongISOYear(2015)).toBe(true); // Jan 1 Thu
  });

  it('returns true for leap years where Jan 1 is Wednesday', () => {
    expect(isLongISOYear(2020)).toBe(true); // Jan 1 Wed, leap year
  });

  it('returns false for short years', () => {
    expect(isLongISOYear(2027)).toBe(false); // Jan 1 Fri
    expect(isLongISOYear(2024)).toBe(false); // Jan 1 Mon
    expect(isLongISOYear(2023)).toBe(false); // Jan 1 Sun
  });
});
