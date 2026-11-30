const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { parseFeature } = require('../out/gherkin');

test('the agent runs one current test and must confirm a bulk run before it starts', async () => {
  const tools = new Map();
  const disposable = { dispose() {} };
  const event = () => disposable;
  const uri = { scheme: 'file', fsPath: '/workspace/project/test.feature' };
  const source = 'Feature: Example\nScenario: One\n  Given the first step\nScenario: Two\n  Given the second step\n';
  const document = { uri, getText: () => source };
  const editor = { document, selection: { active: { line: 2 } } };
  const prompts = [];
  let answer;
  const runs = [];
  const context = { subscriptions: [] };
  const vscode = {
    TestTag: class {},
    TestRunProfileKind: { Run: 1 },
    TestRunRequest: class {
      constructor(include) { this.include = include; }
    },
    LanguageModelToolResult: class {
      constructor(content) { this.content = content; }
    },
    LanguageModelTextPart: class {
      constructor(value) { this.value = value; }
    },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      dispose() {}
    },
    Uri: { file: (fsPath) => ({ scheme: 'file', fsPath }) },
    window: {
      activeTextEditor: editor,
      createOutputChannel: () => disposable,
      showWarningMessage: async (...args) => {
        prompts.push(args);
        return answer;
      },
    },
    tests: {
      createTestController: () => ({
        createRunProfile: () => ({}),
        items: new Map(),
        dispose() {},
      }),
    },
    workspace: {
      workspaceFolders: [],
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      getWorkspaceFolder: () => ({ uri: { fsPath: '/workspace/project' } }),
      createFileSystemWatcher: () => ({
        ...disposable,
        onDidCreate: event,
        onDidChange: event,
        onDidDelete: event,
      }),
      onDidChangeWorkspaceFolders: event,
      onDidChangeConfiguration: event,
      onDidChangeTextDocument: event,
      onDidOpenTextDocument: event,
      onDidSaveTextDocument: event,
      onDidCloseTextDocument: event,
    },
    lm: {
      registerTool: (name, tool) => {
        tools.set(name, tool);
        return disposable;
      },
    },
  };

  const originalLoad = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'vscode' ? vscode : originalLoad.call(this, id, ...args);
    };
    require('../out/extension').activate(context);
  } finally {
    Module._load = originalLoad;
  }

  const provider = context.subscriptions.at(-1);
  const feature = {};
  provider.featureItems.set(uri.fsPath, feature);
  provider.featureSources.set(feature, source);
  for (const definition of parseFeature(source, uri.fsPath).scenarios) {
    const item = { id: definition.id };
    provider.scenarios.set(item.id, { item, uri, line: definition.line, definition });
  }
  provider.run = async (request) => { runs.push(request.include); };

  const tool = tools.get('cucumber-jvm-test-provider_cucumber_run');
  const invoke = async (input) => {
    const result = await tool.invoke({ input }, { isCancellationRequested: false });
    return JSON.parse(result.content[0].value);
  };

  assert.equal((await invoke({})).scenarioCount, 1);
  assert.equal(runs[0][0].id, `${uri.fsPath}:2`);
  assert.equal(prompts.length, 0);

  editor.selection.active.line = 0;
  await assert.rejects(invoke({}), /Place the cursor/);
  assert.equal(runs.length, 1);

  assert.deepEqual(await invoke({ all: true }), { status: 'cancelled', scenarioCount: 0 });
  assert.equal(runs.length, 1);
  assert.equal(prompts[0][1].modal, true);

  assert.deepEqual(await invoke({ featurePath: uri.fsPath }), { status: 'cancelled', scenarioCount: 0 });
  assert.equal(runs.length, 1);

  answer = 'Run Tests';
  assert.equal((await invoke({ all: true })).scenarioCount, 2);
  assert.equal(runs[1].length, 2);
  assert.equal(prompts.length, 3);

  assert.equal((await invoke({ featurePath: uri.fsPath, line: 4 })).scenarioCount, 1);
  assert.equal(runs[2][0].id, `${uri.fsPath}:4`);
  assert.equal(prompts.length, 3);

  await assert.rejects(invoke({ all: true, featurePath: uri.fsPath }), /Use all by itself/);
  provider.dispose();
});
