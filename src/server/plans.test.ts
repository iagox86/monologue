import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlans, resolveSteps } from './plans.ts';

const known = ['french', 'memdeck', 'improv', 'frenchimprov', 'freeform'];
const ok = (y: string) => {
  const r = parsePlans(y, known);
  assert.equal(r.error, undefined, r.error);
  return r.plans!;
};

const YAML_PLAN = `
default:
  - module: french
    minutes: 8
  - pick: rotate
    from: [memdeck, frenchimprov, improv]
weekdays:
  sat:
    - module: memdeck
`;

test('French first, then a rotating pick; Saturdays override', () => {
  const plans = ok(YAML_PLAN);
  const wk = resolveSteps(plans, '2026-12-21'); // Monday
  assert.deepEqual(wk[0], { module: 'french', minutes: 8 });
  assert.ok(['memdeck', 'frenchimprov', 'improv'].includes(wk[1].module));
  assert.deepEqual(resolveSteps(plans, '2026-12-19'), [{ module: 'memdeck', minutes: undefined }]); // Saturday
});

test('rotation visits every module in turn across consecutive days', () => {
  const plans = ok(YAML_PLAN);
  const picks = ['2026-12-21', '2026-12-22', '2026-12-23'].map((d) => resolveSteps(plans, d)[1].module);
  assert.equal(new Set(picks).size, 3);
});

test('a pick avoids a module already used earlier that day', () => {
  const plans = ok('default:\n  - module: memdeck\n  - pick: random\n    from: [memdeck, improv]');
  for (let i = 0; i < 20; i++) {
    const day = `2026-03-${String(i + 1).padStart(2, '0')}`;
    assert.deepEqual(resolveSteps(plans, day).map((s) => s.module), ['memdeck', 'improv']);
  }
});

test('mistakes are reported in plain words', () => {
  assert.match(parsePlans('default:\n  - module: frnch', known).error!, /unknown module "frnch"/);
  assert.match(parsePlans('default:\n  - module: french\n    minutes: 0', known).error!, /minutes/);
  assert.match(parsePlans('default:\n  - pick: sometimes\n    from: [french]', known).error!, /pick must be/);
  assert.match(parsePlans('weekdays: {}', known).error!, /default/);
  assert.match(parsePlans('default: [', known).error!, /YAML error/);
  assert.match(parsePlans('default:\n  - module: french\nweekdays:\n  funday:\n    - module: french', known).error!, /weekdays.funday/);
});
