const assert = require('node:assert/strict');
const test = require('node:test');
const {
  colorizeTestOutput,
  formatPrettyScenarioHeader,
  formatPrettyScenarioOutput,
  formatPrettyStepResult,
  formatScenarioOutput,
  normalizeTestOutput,
  scenarioOutputStyle,
} = require('../out/testOutput');

test('normalizes scenario output line endings to VS Code test output format', () => {
  assert.equal(
    normalizeTestOutput('first\nsecond\r\nthird\rfourth'),
    'first\r\nsecond\r\nthird\r\nfourth',
  );
});

test('formats output with scenario ID and indentation while preserving line breaks', () => {
  assert.equal(
    formatScenarioOutput('Add item (line 12)', 'PASSED: Given cart\r\nLOG: added\n', 2),
    '    [Add item (line 12)] PASSED: Given cart\n    [Add item (line 12)] LOG: added\n',
  );
  assert.equal(formatScenarioOutput('Add item (line 2)', 'one', 5), '      [Add item (line 2)] one');
});

test('formats Test Results output as readable feature and scenario output', () => {
  assert.equal(
    formatPrettyScenarioHeader('Calculator', 'Add two numbers', 19),
    'Feature: Calculator\n\n  Scenario: Add two numbers (line 19)\n',
  );
  assert.equal(
    formatPrettyStepResult('PASSED', 'Given ', 'the calculator was cleared', 2.5),
    '    Given the calculator was cleared\n      PASSED (2.5 ms)\n',
  );
  assert.equal(
    formatPrettyScenarioOutput('  Result: PASSED\n', 2),
    '      Result: PASSED\n',
  );
});

test('colorizes each Testing output line independently', () => {
  assert.equal(
    colorizeTestOutput('one\ntwo\n', '23;107;39'),
    '\u001b[1;38;2;23;107;39mone\u001b[0m\n\u001b[1;38;2;23;107;39mtwo\u001b[0m\n',
  );
});

test('assigns a consistent one-of-four style to each scenario', () => {
  const styles = [0, 1, 2, 3].map((index) => scenarioOutputStyle(index, 'light'));
  assert.deepEqual(styles.map((style) => style.indentation), [0, 1, 2, 3]);
  assert.equal(new Set(styles.map((style) => style.color)).size, 4);
  assert.deepEqual(scenarioOutputStyle(4, 'light'), styles[0]);
  assert.notEqual(scenarioOutputStyle(0, 'dark').color, styles[0].color);
});
