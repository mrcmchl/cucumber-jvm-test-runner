const assert = require('node:assert/strict');
const test = require('node:test');
const { matchByIdentity, parseFeature, scenarioAtLine } = require('../out/gherkin');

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

test('matches reordered examples by their data and ignores pure line changes', () => {
  const feature = (rows) => parseFeature([
    'Feature: Calculator',
    '  Scenario Outline: Add <number>',
    '    Given the number <number>',
    '    Examples:',
    '      | number |',
    ...rows,
  ].join('\n'), 'calculator.feature').scenarios;

  const before = feature(['      | 1 |', '      | 2 |']);
  const after = feature(['', '      | 2 |', '      | 1 |']);
  const matches = matchByIdentity(before, after);

  assert.equal(matches.get(after[0]), before[1]);
  assert.equal(matches.get(after[1]), before[0]);
  assert.equal(after[0].fingerprint, before[1].fingerprint);
  assert.equal(after[0].outlineName, 'Add <number>');
});

test('identical examples require an editor anchor to inherit an identity', () => {
  const source = [
    'Feature: Calculator',
    '  Scenario Outline: Add',
    '    Given the number <number>',
    '    Examples:',
    '      | number |',
    '      | 1 |',
    '      | 1 |',
  ].join('\n');
  const before = parseFeature(source, 'calculator.feature').scenarios;
  const after = parseFeature('\n' + source, 'calculator.feature').scenarios;

  assert.equal(matchByIdentity(before, after).size, 0);
  assert.equal(matchByIdentity(before, after, new Map([[after[0], before[0]]])).get(after[0]), before[0]);
});

test('an anchored example keeps its test identity when its value changes', () => {
  const source = [
    'Feature: Calculator',
    '  Scenario Outline: Add',
    '    Given the number <number>',
    '    Examples:',
    '      | number |',
    '      | 1 |',
  ].join('\n');
  const before = parseFeature(source, 'calculator.feature').scenarios;
  const after = parseFeature(source.replace('| 1 |', '| 2 |'), 'calculator.feature').scenarios;

  assert.equal(matchByIdentity(before, after, new Map([[after[0], before[0]]])).get(after[0]), before[0]);
  assert.notEqual(after[0].fingerprint, before[0].fingerprint);
});

test('result fingerprints include background arguments and inherited tags', () => {
  const source = [
    '@tag',
    'Feature: Calculator',
    '  Background:',
    '    Given the registers',
    '      | value |',
    '      | zero  |',
    '  Scenario: Clear',
    '    When I reset',
  ].join('\n');
  const before = parseFeature(source, 'calculator.feature').scenarios;
  for (const changed of [source.replace('zero', 'one'), source.replace('@tag', '@other')]) {
    const after = parseFeature(changed, 'calculator.feature').scenarios;
    assert.equal(matchByIdentity(before, after).get(after[0]), before[0]);
    assert.notEqual(after[0].fingerprint, before[0].fingerprint);
  }
  const shifted = parseFeature('\n' + source, 'calculator.feature').scenarios;
  assert.equal(shifted[0].fingerprint, before[0].fingerprint);
});

test('cursor selection resolves one scenario or Examples row and never expands a group', () => {
  const { scenarios } = parseFeature([
    'Feature: Calculator',
    '  Background:',
    '    Given the registers',
    '  Scenario: Clear',
    '    When I reset',
    '  Scenario Outline: Add',
    '    When I add <number>',
    '    Examples:',
    '      | number |',
    '      | 1 |',
    '      | 2 |',
  ].join('\n'), 'calculator.feature');

  for (const line of [1, 3, 6, 7, 8, 9, 12]) {
    assert.equal(scenarioAtLine(scenarios, line), undefined, `line ${line}`);
  }
  assert.equal(scenarioAtLine(scenarios, 4), scenarios[0]);
  assert.equal(scenarioAtLine(scenarios, 5), scenarios[0]);
  assert.equal(scenarioAtLine(scenarios, 10), scenarios[1]);
  assert.equal(scenarioAtLine(scenarios, 11), scenarios[2]);
});
