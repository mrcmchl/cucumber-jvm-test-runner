const assert = require('node:assert/strict');
const test = require('node:test');
const {
  AgentRunStore,
  getAgentRunEventPage,
  getAgentRunOutputPage,
} = require('../out/agentRuns');

test('stores every event in sequence and notifies result pollers', () => {
  const store = new AgentRunStore();
  const run = store.create('run-1', 2);
  let notifications = 0;
  run.listeners.add(() => notifications++);

  store.append(run, { meta: { protocolVersion: '1' }, gherkinDocument: { uri: 'a.feature' } });
  store.append(run, { testRunFinished: { success: true } });
  store.update(run, 'completed');

  assert.deepEqual(run.events.map((event) => event.sequence), [1, 2]);
  assert.equal(run.events[0].envelope.gherkinDocument.uri, 'a.feature');
  assert.equal(run.status, 'completed');
  assert.equal(notifications, 3);
});

test('pages events by cursor without gaps or duplicates', () => {
  const store = new AgentRunStore();
  const run = store.create('run-2', 1);
  for (let index = 0; index < 101; index++) {
    store.append(run, { event: { index } });
  }

  const firstPage = getAgentRunEventPage(run, 0, 100);
  const secondPage = getAgentRunEventPage(run, firstPage.cursor, 100);

  assert.equal(firstPage.events.length, 100);
  assert.equal(firstPage.cursor, 100);
  assert.equal(firstPage.hasMore, true);
  assert.deepEqual(secondPage.events.map((event) => event.sequence), [101]);
  assert.equal(secondPage.cursor, 101);
  assert.equal(secondPage.hasMore, false);
});

test('stores and pages output channel chunks with their source', () => {
  const store = new AgentRunStore();
  const run = store.create('run-output', 1);
  let notifications = 0;
  run.listeners.add(() => notifications++);

  store.appendOutput(run, 'stdout', 'Cucumber started\n');
  store.appendOutput(run, 'scenario', '[Add (line 1)] PASSED\n');

  const page = getAgentRunOutputPage(run, 0, 1);
  const nextPage = getAgentRunOutputPage(run, page.cursor, 1);

  assert.deepEqual(page.output.map(({ sequence, source, text }) => ({ sequence, source, text })), [
    { sequence: 1, source: 'stdout', text: 'Cucumber started\n' },
  ]);
  assert.equal(page.cursor, 1);
  assert.equal(page.hasMore, true);
  assert.equal(nextPage.output[0].source, 'scenario');
  assert.equal(nextPage.output[0].text, '[Add (line 1)] PASSED\n');
  assert.equal(nextPage.cursor, 2);
  assert.equal(nextPage.hasMore, false);
  assert.equal(notifications, 2);
});
