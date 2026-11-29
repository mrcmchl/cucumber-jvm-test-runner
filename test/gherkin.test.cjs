const assert = require('node:assert/strict');
const test = require('node:test');
const { parseFeature } = require('../out/gherkin');

test('discovers each scenario outline row and its source locations', () => {
  const source = [
    'Feature: Calculator',
    '  Scenario Outline: Add numbers',
    '    Given the calculator is clear',
    '    When I add <left> and <right>',
    '    Then the result is <total>',
    '',
    '    Examples:',
    '      | left | right | total |',
    '      | 1    | 2     | 3     |',
    '      | -4   | 9     | 5     |',
  ].join('\n');

  const feature = parseFeature(source, 'calculator.feature');

  assert.equal(feature.name, 'Calculator');
  assert.equal(feature.line, 1);
  assert.equal(feature.scenarios.length, 2);
  assert.deepEqual(feature.scenarios.map((scenario) => scenario.line), [9, 10]);
  assert.deepEqual(feature.scenarios.map((scenario) => scenario.outlineLine), [2, 2]);
  assert.deepEqual(feature.scenarios[0].steps.map((step) => step.name), [
    'the calculator is clear',
    'I add 1 and 2',
    'the result is 3',
  ]);
  assert.deepEqual(feature.scenarios[0].steps.map((step) => step.keyword), [
    'Given ',
    'When ',
    'Then ',
  ]);
  assert.deepEqual(feature.scenarios[1].steps.map((step) => step.line), [3, 4, 5]);
});

test('records feature and ordinary scenario header lines', () => {
  const feature = parseFeature([
    'Feature: Calculator',
    '  Scenario: Clear',
    '    Given the calculator is clear',
  ].join('\n'), 'calculator.feature');

  assert.equal(feature.line, 1);
  assert.equal(feature.scenarios[0].line, 2);
  assert.equal(feature.scenarios[0].outlineLine, undefined);
});

test('recomputes feature and scenario lines from updated source', () => {
  const uri = 'calculator.feature';
  const initial = parseFeature([
    'Feature: Calculator',
    '  Scenario: Clear',
    '    Given the calculator is clear',
  ].join('\n'), uri);
  const updated = parseFeature([
    '# setup',
    'Feature: Calculator',
    '  Scenario: Clear',
    '    Given the calculator is clear',
    '  Scenario: Add',
    '    Given the calculator is ready',
  ].join('\n'), uri);

  assert.equal(initial.line, 1);
  assert.equal(initial.scenarios[0].line, 2);
  assert.equal(updated.line, 2);
  assert.deepEqual(updated.scenarios.map((scenario) => scenario.line), [3, 5]);
});
