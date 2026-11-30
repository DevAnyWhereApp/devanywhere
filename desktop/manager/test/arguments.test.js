// The argv grammar, pinned because its first version had a defect that only a
// command line can produce: `--component workbench check` was read as the command
// `workbench`, and the answer was "unknown command: workbench".
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseManagerArguments } from '../src/arguments.js';

test('reads the command, not the value of the flag before it', () => {
  assert.deepEqual(parseManagerArguments(['--component', 'workbench', 'check']), {
    command: 'check',
    component: 'workbench',
    componentRequested: true,
    force: false,
  });
});

test('accepts the flag after the command and in its --flag=value form', () => {
  assert.equal(parseManagerArguments(['check', '--component', 'notetaker']).command, 'check');
  assert.equal(parseManagerArguments(['check', '--component', 'notetaker']).component, 'notetaker');
  assert.equal(parseManagerArguments(['check', '--component=notetaker']).component, 'notetaker');
  assert.equal(parseManagerArguments(['--component=notetaker', 'check']).command, 'check');
});

test('distinguishes "no component asked for" from "the flag was left empty"', () => {
  assert.equal(parseManagerArguments(['check']).componentRequested, false);
  assert.equal(parseManagerArguments(['check']).component, null);
  // Malformed, and the caller has to be able to tell: an empty name must fail
  // rather than quietly acting on the default component.
  assert.equal(parseManagerArguments(['check', '--component']).componentRequested, true);
  assert.equal(parseManagerArguments(['check', '--component']).component, '');
  assert.equal(parseManagerArguments(['check', '--component=']).component, '');
});

test('recognises --force and ignores the flags it does not use', () => {
  assert.equal(parseManagerArguments(['update', '--force']).force, true);
  assert.equal(parseManagerArguments(['update', '--json']).command, 'update');
  assert.equal(parseManagerArguments(['--json']).command, 'start');
});
