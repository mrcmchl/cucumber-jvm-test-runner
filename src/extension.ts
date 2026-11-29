/**
 * VS Code integration for discovering and running Cucumber-JVM feature files.
 *
 * This provider owns the Test Explorer controller, the Cucumber CLI process,
 * and the small Language Model tools used by VS Code agents. Feature parsing,
 * agent-run paging, and Test Output formatting live in dedicated modules.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import { parseFeature, ParsedScenario } from './gherkin';
import {
  AgentRun,
  AgentRunStore,
  getAgentRunEventPage,
  getAgentRunOutputPage,
} from './agentRuns';
import {
  colorizeTestOutput,
  formatPrettyScenarioHeader,
  formatPrettyScenarioOutput,
  formatPrettyStepResult,
  formatScenarioOutput,
  normalizeTestOutput,
  scenarioOutputStyle,
} from './testOutput';

type JsonRecord = Record<string, unknown>;

interface StepRecord {
  definition: ParsedScenario['steps'][number];
}

/** A discovered scenario and all of the Test Items that represent it. */
interface ScenarioRecord {
  item: vscode.TestItem;
  uri: vscode.Uri;
  line: number;
  name: string;
  outputStyleIndex: number;
  steps: StepRecord[];
}

/** Runtime state derived from Cucumber Messages while a test case is executing. */
interface RuntimeCase {
  item: vscode.TestItem;
  scenario: ScenarioRecord;
  steps: Map<string, StepRecord>;
  status: string;
  duration: number;
  errors: string[];
}

interface CucumberRunToolInput {
  featurePath?: string;
  line?: number;
}

interface CucumberGetResultsToolInput {
  runId: string;
  cursor?: number;
  waitMs?: number;
}

interface CucumberGetOutputToolInput {
  runId: string;
  cursor?: number;
  waitMs?: number;
}

const agentEventBatchSize = 100;
const agentOutputBatchSize = 100;
const defaultAgentPollIntervalMs = 1000;
const maximumAgentPollIntervalMs = 5000;
const featureEditDebounceMs = 2000;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null;

function config<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('cucumberJvm').get<T>(key, fallback);
}

function absolutePath(root: string, value: string): string {
  const expanded = value.replace(/\$\{workspaceFolder\}/g, root);
  return path.isAbsolute(expanded) ? expanded : path.resolve(root, expanded);
}

function normalizedUri(root: string, uri: string): string {
  const filePath = uri.startsWith('file:')
    ? vscode.Uri.parse(uri).fsPath
    : absolutePath(root, uri);
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function durationMilliseconds(value: unknown): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const seconds = typeof value.seconds === 'number' ? value.seconds : 0;
  const nanos = typeof value.nanos === 'number' ? value.nanos : 0;
  return seconds * 1000 + nanos / 1_000_000;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getMessage(envelope: JsonRecord): [string, JsonRecord] | undefined {
  for (const [key, value] of Object.entries(envelope)) {
    if (key !== 'meta' && isRecord(value)) {
      return [key, value];
    }
  }
  return undefined;
}

function collectAstLines(value: unknown, lines: Map<string, number>): void {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectAstLines(entry, lines));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  if (
    typeof value.id === 'string'
    && isRecord(value.location)
    && typeof value.location.line === 'number'
  ) {
    lines.set(value.id, value.location.line);
  }
  Object.values(value).forEach((entry) => collectAstLines(entry, lines));
}

function testStatus(status: unknown): 'passed' | 'skipped' | 'failed' {
  if (status === 'PASSED') {
    return 'passed';
  }
  if (status === 'SKIPPED' || status === 'UNTESTED') {
    return 'skipped';
  }
  return 'failed';
}

function scenarioLogId(scenario: ScenarioRecord): string {
  return `${scenario.name} (line ${scenario.line})`;
}

function lineRange(line: number): vscode.Range {
  const position = new vscode.Position(line - 1, 0);
  return new vscode.Range(position, position);
}

class CucumberTestProvider implements vscode.Disposable {
  /** The VS Code Test Tag that identifies items runnable by this extension. */
  private readonly runnableTag = new vscode.TestTag('cucumber-runnable');
  private readonly controller = vscode.tests.createTestController(
    'cucumberJvm',
    'Cucumber-JVM',
  );
  private readonly runProfile: vscode.TestRunProfile;
  private readonly output = vscode.window.createOutputChannel('Cucumber-JVM');
  private readonly agentRuns = new AgentRunStore();
  private readonly scenarios = new Map<string, ScenarioRecord>();
  private readonly scenarioByName = new Map<string, ScenarioRecord[]>();
  private readonly featureItems = new Map<string, vscode.TestItem>();
  private readonly featureRefreshTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingFeatureUris = new Map<string, vscode.Uri>();
  private readonly featureUpdateVersions = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];
  private refreshTimer: NodeJS.Timeout | undefined;
  private refreshTask: Promise<void> = Promise.resolve();
  private refreshGeneration = 0;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.controller.refreshHandler = () => this.refreshAndTrack();
    this.runProfile = this.controller.createRunProfile(
      'Run Cucumber scenarios',
      vscode.TestRunProfileKind.Run,
      (request, token) => this.run(request, token),
      true,
      this.runnableTag,
    );
    context.subscriptions.push(
      vscode.lm.registerTool<CucumberRunToolInput>('cucumber-jvm-test-provider_cucumber_run', {
        prepareInvocation: ({ input }) => {
          const selection = input.featurePath
            ? ` ${input.featurePath}${input.line === undefined ? '' : `:${input.line}`}`
            : ' all discovered scenarios';
          return {
            invocationMessage: 'Starting Cucumber-JVM tests',
            confirmationMessages: {
              title: 'Run Cucumber-JVM tests',
              message: new vscode.MarkdownString(
                `Run${selection}? This executes the selected tests using the configured Java classpath.`,
              ),
            },
          };
        },
        invoke: (options, token) => this.invokeCucumberRun(options.input, token),
      }),
      vscode.lm.registerTool<CucumberGetResultsToolInput>(
        'cucumber-jvm-test-provider_cucumber_get_results',
        {
          prepareInvocation: () => ({ invocationMessage: 'Checking Cucumber-JVM results' }),
          invoke: (options, token) => this.invokeCucumberGetResults(options.input, token),
        },
      ),
      vscode.lm.registerTool<CucumberGetOutputToolInput>(
        'cucumber-jvm-test-provider_cucumber_get_output',
        {
          prepareInvocation: () => ({ invocationMessage: 'Reading Cucumber-JVM output' }),
          invoke: (options, token) => this.invokeCucumberGetOutput(options.input, token),
        },
      ),
    );

    const watcher = vscode.workspace.createFileSystemWatcher('**/*.feature');
    this.disposables.push(
      watcher,
      watcher.onDidCreate(() => this.scheduleRefresh()),
      watcher.onDidChange((uri) => this.scheduleFeatureUpdate(uri)),
      watcher.onDidDelete(() => this.scheduleRefresh()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('cucumberJvm.features')) {
          this.scheduleRefresh();
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.scheduleFeatureUpdate(event.document.uri);
      }),
      vscode.workspace.onDidSaveTextDocument((document) => {
        this.scheduleFeatureUpdate(document.uri);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.scheduleFeatureUpdate(document.uri);
      }),
    );
    this.refreshAndTrack();
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.featureRefreshTimers.forEach((timer) => clearTimeout(timer));
    this.featureRefreshTimers.clear();
    this.pendingFeatureUris.clear();
    this.disposables.forEach((disposable) => disposable.dispose());
    this.controller.dispose();
    this.output.dispose();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshAndTrack();
    }, 150);
  }

  private refreshAndTrack(): Promise<void> {
    this.refreshTask = this.refresh();
    return this.refreshTask;
  }

  private async settleDiscoveryForAgentRun(): Promise<void> {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
      await this.refreshAndTrack();
    } else {
      await this.refreshTask;
    }

    const pending = [...this.pendingFeatureUris.entries()];
    pending.forEach(([key]) => {
      const timer = this.featureRefreshTimers.get(key);
      if (timer) {
        clearTimeout(timer);
      }
      this.featureRefreshTimers.delete(key);
      this.pendingFeatureUris.delete(key);
    });
    await Promise.all(pending.map(([, uri]) => this.updateFeatureFromWorkspace(uri)));
  }

  private featureKey(uri: vscode.Uri): string {
    const filePath = path.resolve(uri.fsPath);
    return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  }

  private scheduleFeatureUpdate(uri: vscode.Uri): void {
    if (uri.scheme !== 'file' || path.extname(uri.fsPath).toLowerCase() !== '.feature') {
      return;
    }

    const key = this.featureKey(uri);
    const featureItem = this.featureItems.get(key);
    const existing = this.featureRefreshTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    } else if (featureItem) {
      // Mark only this feature and its descendants outdated as soon as editing starts.
      this.controller.invalidateTestResults(featureItem);
    }
    const version = (this.featureUpdateVersions.get(key) ?? 0) + 1;
    this.featureUpdateVersions.set(key, version);
    this.pendingFeatureUris.set(key, uri);
    this.featureRefreshTimers.set(key, setTimeout(() => {
      this.featureRefreshTimers.delete(key);
      this.pendingFeatureUris.delete(key);
      if (!this.featureItems.has(key)) {
        this.scheduleRefresh();
        return;
      }
      void this.updateFeatureFromWorkspace(uri, version).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`Could not update feature ${uri.fsPath}: ${message}`);
      });
    }, featureEditDebounceMs));
  }

  private async updateFeatureFromWorkspace(
    uri: vscode.Uri,
    version = this.featureUpdateVersions.get(this.featureKey(uri)) ?? 0,
  ): Promise<void> {
    const key = this.featureKey(uri);
    const featureItem = this.featureItems.get(key);
    if (!featureItem) {
      return;
    }

    const isCurrent = (): boolean =>
      this.featureItems.get(key) === featureItem
      && (this.featureUpdateVersions.get(key) ?? 0) === version;

    const document = vscode.workspace.textDocuments.find(
      (candidate) => this.featureKey(candidate.uri) === key,
    );
    try {
      const source = document ? document.getText() : await fs.readFile(uri.fsPath, 'utf8');
      if (!isCurrent()) {
        return;
      }
      this.updateFeature(uri, source, featureItem);
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.clearFeatureScenarios(uri, featureItem);
      featureItem.label = `Could not read ${path.basename(uri.fsPath)}`;
      featureItem.range = undefined;
      featureItem.error = message;
      featureItem.tags = [];
      this.output.appendLine(`Could not read feature ${uri.fsPath}: ${message}`);
    }
  }

  private async refresh(): Promise<void> {
    // Discovery resets all scenario IDs and rebuilds the controller hierarchy.
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) {
      return;
    }

    const generation = ++this.refreshGeneration;
    this.featureRefreshTimers.forEach((timer) => clearTimeout(timer));
    this.featureRefreshTimers.clear();
    this.pendingFeatureUris.clear();
    this.featureItems.forEach((_, key) => {
      this.featureUpdateVersions.set(key, (this.featureUpdateVersions.get(key) ?? 0) + 1);
    });
    this.controller.invalidateTestResults();
    this.scenarios.clear();
    this.scenarioByName.clear();
    this.featureItems.clear();
    this.controller.items.replace([]);
    const patterns = config<string[]>('features', ['src/test/resources/**/*.feature']);
    const found = new Map<string, vscode.Uri>();

    for (const folder of folders) {
      for (const pattern of patterns) {
        const files = await vscode.workspace.findFiles(
          new vscode.RelativePattern(folder, pattern),
          '**/{target,node_modules}/**',
        );
        if (generation !== this.refreshGeneration) {
          return;
        }
        files.forEach((uri) => found.set(uri.fsPath, uri));
      }
    }

    for (const uri of found.values()) {
      const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath
        ?? folders[0].uri.fsPath;
      const featureItem = this.controller.createTestItem(
        `feature:${uri.fsPath}`,
        path.basename(uri.fsPath),
        uri,
      );
      featureItem.canResolveChildren = false;
      featureItem.tags = [this.runnableTag];
      this.featureItems.set(this.featureKey(uri), featureItem);
      this.controller.items.add(featureItem);

      const key = this.featureKey(uri);
      const document = vscode.workspace.textDocuments.find(
        (candidate) => this.featureKey(candidate.uri) === key,
      );
      try {
        const source = document ? document.getText() : await fs.readFile(uri.fsPath, 'utf8');
        if (generation !== this.refreshGeneration) {
          return;
        }
        this.updateFeature(uri, source, featureItem, root);
      } catch (error) {
        if (generation !== this.refreshGeneration) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        featureItem.label = `Could not read ${path.basename(uri.fsPath)}`;
        featureItem.range = undefined;
        featureItem.error = message;
        featureItem.tags = [];
        this.output.appendLine(`Could not read feature ${uri.fsPath}: ${message}`);
      }
    }
  }

  private updateFeature(
    uri: vscode.Uri,
    source: string,
    featureItem: vscode.TestItem,
    root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? uri.fsPath,
  ): void {
    // Replace only this feature's scenarios and preserve the rest of the tree.
    this.clearFeatureScenarios(uri, featureItem);
    featureItem.range = undefined;
    try {
      const feature = parseFeature(source, uri.fsPath);
      featureItem.label = feature.name;
      featureItem.range = feature.line === undefined ? undefined : lineRange(feature.line);
      featureItem.error = undefined;
      featureItem.tags = [this.runnableTag];

      const nameCounts = new Map<string, number>();
      const outlineItems = new Map<number, vscode.TestItem>();
      feature.scenarios.forEach((scenario) => {
        nameCounts.set(scenario.name, (nameCounts.get(scenario.name) ?? 0) + 1);
      });
      feature.scenarios.forEach((scenario) => {
        const label = (nameCounts.get(scenario.name) ?? 0) > 1
          ? `${scenario.name} (line ${scenario.line})`
          : scenario.name;
        let parent = featureItem;
        if (scenario.outlineLine !== undefined) {
          let outlineItem = outlineItems.get(scenario.outlineLine);
          if (!outlineItem) {
            outlineItem = this.controller.createTestItem(
              `outline:${uri.fsPath}:${scenario.outlineLine}`,
              scenario.name,
              uri,
            );
            outlineItem.tags = [this.runnableTag];
            outlineItem.range = lineRange(scenario.outlineLine);
            featureItem.children.add(outlineItem);
            outlineItems.set(scenario.outlineLine, outlineItem);
          }
          parent = outlineItem;
        }
        this.addScenario(root, uri, parent, scenario, label);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      featureItem.label = `Could not parse ${path.basename(uri.fsPath)}`;
      featureItem.error = message;
      featureItem.tags = [];
      this.output.appendLine(`Feature parse error in ${uri.fsPath}: ${message}`);
    }
  }

  private clearFeatureScenarios(uri: vscode.Uri, featureItem: vscode.TestItem): void {
    const key = this.featureKey(uri);
    for (const [id, scenario] of this.scenarios) {
      if (this.featureKey(scenario.uri) === key) {
        this.scenarios.delete(id);
      }
    }
    for (const [name, scenarios] of this.scenarioByName) {
      const remaining = scenarios.filter((scenario) => this.featureKey(scenario.uri) !== key);
      if (remaining.length) {
        this.scenarioByName.set(name, remaining);
      } else {
        this.scenarioByName.delete(name);
      }
    }
    featureItem.children.replace([]);
  }

  private addScenario(
    root: string,
    uri: vscode.Uri,
    parentItem: vscode.TestItem,
    scenario: ParsedScenario,
    label: string,
  ): void {
    const scenarioItem = this.controller.createTestItem(
      `scenario:${scenario.id}`,
      label,
      uri,
    );
    scenarioItem.tags = [this.runnableTag];
    scenarioItem.range = lineRange(scenario.line);
    parentItem.children.add(scenarioItem);

    const steps = scenario.steps.map((definition) => {
      const stepItem = this.controller.createTestItem(
        definition.id,
        `${definition.keyword}${definition.name}`,
        uri,
      );
      scenarioItem.children.add(stepItem);
      return { definition };
    });

    const record = {
      item: scenarioItem,
      uri,
      line: scenario.line,
      name: scenario.name,
      outputStyleIndex: this.scenarios.size % 4,
      steps,
    };
    this.scenarios.set(scenarioItem.id, record);
    const key = `${normalizedUri(root, uri.fsPath)}|${record.name}`;
    this.scenarioByName.set(key, [...(this.scenarioByName.get(key) ?? []), record]);
  }

  private selectAgentScenarios(input: CucumberRunToolInput): ScenarioRecord[] {
    if (input.line !== undefined && !Number.isInteger(input.line)) {
      throw new Error('line must be a positive integer.');
    }
    if (input.line !== undefined && input.line < 1) {
      throw new Error('line must be a positive integer.');
    }
    if (!input.featurePath && input.line !== undefined) {
      throw new Error('Provide featurePath when selecting a scenario by line.');
    }

    let candidates = [...this.scenarios.values()];
    if (input.featurePath) {
      const featurePath = input.featurePath.startsWith('file:')
        ? vscode.Uri.parse(input.featurePath).fsPath
        : input.featurePath;
      const normalizedTargets = new Set<string>();
      if (path.isAbsolute(featurePath)) {
        normalizedTargets.add(this.featureKey(vscode.Uri.file(featurePath)));
      } else {
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
          normalizedTargets.add(this.featureKey(
            vscode.Uri.file(path.resolve(folder.uri.fsPath, featurePath)),
          ));
        }
      }
      candidates = candidates.filter((scenario) =>
        normalizedTargets.has(this.featureKey(scenario.uri)));
    }
    if (input.line !== undefined) {
      candidates = candidates.filter((scenario) => scenario.line === input.line);
    }
    if (!candidates.length) {
      throw new Error('No discovered Cucumber scenarios match the requested feature and line.');
    }
    return candidates;
  }

  private toolResult(value: unknown): vscode.LanguageModelToolResult {
    return new vscode.LanguageModelToolResult([
      new vscode.LanguageModelTextPart(JSON.stringify(value)),
    ]);
  }

  private async invokeCucumberRun(
    input: CucumberRunToolInput,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    if (token.isCancellationRequested) {
      throw new Error('Cucumber run request was cancelled before it started.');
    }
    await this.settleDiscoveryForAgentRun();
    if (token.isCancellationRequested) {
      throw new Error('Cucumber run request was cancelled before it started.');
    }
    const selected = this.selectAgentScenarios(input);
    const runId = randomUUID();
    const agentRun = this.agentRuns.create(runId, selected.length);
    const request = new vscode.TestRunRequest(
      selected.map((scenario) => scenario.item),
      undefined,
      this.runProfile,
    );
    const cancellation = new vscode.CancellationTokenSource();
    void this.run(request, cancellation.token, agentRun)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.agentRuns.update(agentRun, 'failed', message);
      })
      .finally(() => cancellation.dispose());

    return this.toolResult({
      runId,
      status: agentRun.status,
      scenarioCount: selected.length,
      nextStep: 'Call cucumber_get_results and cucumber_get_output with this runId and cursor 0. Continue with each tool using its returned cursor until running is false and hasMore is false.',
    });
  }

  private async invokeCucumberGetResults(
    input: CucumberGetResultsToolInput,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    const agentRun = this.agentRuns.get(input.runId);
    if (!agentRun) {
      throw new Error(`Unknown Cucumber run ID "${input.runId}".`);
    }
    const cursor = input.cursor ?? 0;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > agentRun.events.length) {
      throw new Error(`cursor must be an integer from 0 to ${agentRun.events.length}.`);
    }
    const waitMs = input.waitMs ?? defaultAgentPollIntervalMs;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > maximumAgentPollIntervalMs) {
      throw new Error(`waitMs must be an integer from 0 to ${maximumAgentPollIntervalMs}.`);
    }

    if (cursor === agentRun.events.length && agentRun.status !== 'completed'
      && agentRun.status !== 'failed' && agentRun.status !== 'cancelled' && waitMs > 0) {
      await this.waitForAgentRunUpdate(agentRun, waitMs, token);
    }

    const page = getAgentRunEventPage(agentRun, cursor, agentEventBatchSize);
    return this.toolResult({
      runId: agentRun.id,
      status: agentRun.status,
      running: agentRun.status === 'starting' || agentRun.status === 'running',
      scenarioCount: agentRun.scenarioCount,
      ...(agentRun.error ? { error: agentRun.error } : {}),
      events: page.events,
      cursor: page.cursor,
      hasMore: page.hasMore,
      pollIntervalMs: defaultAgentPollIntervalMs,
    });
  }

  private async invokeCucumberGetOutput(
    input: CucumberGetOutputToolInput,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    const agentRun = this.agentRuns.get(input.runId);
    if (!agentRun) {
      throw new Error(`Unknown Cucumber run ID "${input.runId}".`);
    }
    const cursor = input.cursor ?? 0;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > agentRun.output.length) {
      throw new Error(`cursor must be an integer from 0 to ${agentRun.output.length}.`);
    }
    const waitMs = input.waitMs ?? defaultAgentPollIntervalMs;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > maximumAgentPollIntervalMs) {
      throw new Error(`waitMs must be an integer from 0 to ${maximumAgentPollIntervalMs}.`);
    }

    if (cursor === agentRun.output.length && agentRun.status !== 'completed'
      && agentRun.status !== 'failed' && agentRun.status !== 'cancelled' && waitMs > 0) {
      await this.waitForAgentRunUpdate(agentRun, waitMs, token);
    }

    const page = getAgentRunOutputPage(agentRun, cursor, agentOutputBatchSize);
    return this.toolResult({
      runId: agentRun.id,
      status: agentRun.status,
      running: agentRun.status === 'starting' || agentRun.status === 'running',
      output: page.output,
      cursor: page.cursor,
      hasMore: page.hasMore,
      pollIntervalMs: defaultAgentPollIntervalMs,
    });
  }

  private waitForAgentRunUpdate(
    agentRun: AgentRun,
    waitMs: number,
    token: vscode.CancellationToken,
  ): Promise<void> {
    return new Promise((resolve) => {
      let timeout: NodeJS.Timeout;
      let cancellation: vscode.Disposable | undefined;
      const finish = (): void => {
        clearTimeout(timeout);
        cancellation?.dispose();
        agentRun.listeners.delete(finish);
        resolve();
      };
      timeout = setTimeout(finish, waitMs);
      agentRun.listeners.add(finish);
      cancellation = token.onCancellationRequested(finish);
      if (token.isCancellationRequested) {
        finish();
      }
    });
  }

  private selectedScenarios(request: vscode.TestRunRequest): ScenarioRecord[] {
    const selected = new Map<string, ScenarioRecord>();
    const excluded = new Set<string>();

    const markExcluded = (item: vscode.TestItem): void => {
      excluded.add(item.id);
      item.children.forEach(markExcluded);
    };
    request.exclude?.forEach(markExcluded);

    const visit = (item: vscode.TestItem): void => {
      if (excluded.has(item.id)) {
        return;
      }
      const scenario = this.scenarios.get(item.id);
      if (scenario) {
        selected.set(item.id, scenario);
        return;
      }
      item.children.forEach(visit);
    };

    if (request.include?.length) {
      request.include.forEach(visit);
    } else {
      this.controller.items.forEach(visit);
    }

    return [...selected.values()];
  }

  /** Marks a run as failed before the Java process starts. */
  private failBeforeStart(
    run: vscode.TestRun,
    selected: ScenarioRecord[],
    testMessage: string,
    agentRun?: AgentRun,
    agentError = testMessage,
  ): void {
    selected.forEach((scenario) => {
      run.failed(scenario.item, new vscode.TestMessage(testMessage));
    });
    run.end();
    if (agentRun) {
      this.agentRuns.update(agentRun, 'failed', agentError);
    }
  }

  private async run(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    agentRun?: AgentRun,
  ): Promise<void> {
    // Test Run lifecycle: validate -> start Java -> stream Messages -> finalize.
    const appendRunOutput = (
      text: string,
      source: 'scenario' | 'stdout' | 'stderr' | 'extension',
    ): void => {
      this.output.append(text);
      if (agentRun) {
        this.agentRuns.appendOutput(agentRun, source, text);
      }
    };
    const run = this.controller.createTestRun(request);
    const selected = this.selectedScenarios(request);
    if (!selected.length) {
      run.end();
      if (agentRun) {
        this.agentRuns.update(agentRun, 'completed');
      }
      return;
    }
    if (agentRun) {
      this.agentRuns.update(agentRun, 'running');
    }

    for (const scenario of selected) {
      run.enqueued(scenario.item);
    }

    const workspaceRoots = new Set(
      selected.map((scenario) =>
        vscode.workspace.getWorkspaceFolder(scenario.uri)?.uri.fsPath
          ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
          ?? ''),
    );
    if (workspaceRoots.size > 1) {
      this.failBeforeStart(
        run,
        selected,
        'Run scenarios from one workspace folder at a time.',
        agentRun,
      );
      return;
    }

    const root = [...workspaceRoots][0]
      || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      this.failBeforeStart(
        run,
        selected,
        'Open a workspace folder to run Cucumber.',
        agentRun,
      );
      return;
    }

    const classpath = config<string[]>('classpath', [])
      .filter((entry) => entry.trim().length > 0)
      .map((entry) => absolutePath(root, entry));
    if (!classpath.length) {
      this.failBeforeStart(
        run,
        selected,
        'Configure cucumberJvm.classpath with compiled glue and dependency JARs.',
        agentRun,
        'Configure cucumberJvm.classpath before running scenarios.',
      );
      void vscode.window.showErrorMessage(
        'Cucumber-JVM: configure cucumberJvm.classpath before running scenarios.',
      );
      return;
    }
    const glue = config<string[]>('glue', []);
    if (!glue.length) {
      this.failBeforeStart(
        run,
        selected,
        'Configure cucumberJvm.glue to restrict Cucumber step discovery.',
        agentRun,
        'Configure cucumberJvm.glue with the package containing your step definitions.',
      );
      void vscode.window.showErrorMessage(
        'Cucumber-JVM: configure cucumberJvm.glue with the package containing your step definitions.',
      );
      return;
    }

    const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'cucumber-jvm-'));
    const messagesPath = path.join(temporaryDirectory, 'messages.ndjson');
    const java = config<string>('java', 'java');
    const threads = Math.max(1, config<number>('threads', 1));
    const tags = config<string>('tags', '').trim();
    const cliOptions = config<string[]>('cliOptions', []);
    const featureArgs = selected.map((scenario) => `${scenario.uri.fsPath}:${scenario.line}`);
    const args = [
      '-cp',
      classpath.join(path.delimiter),
      'io.cucumber.core.cli.Main',
      '--threads',
      String(threads),
      ...glue.flatMap((packageName) => ['--glue', packageName]),
      ...(tags ? ['--tags', tags] : []),
      '--plugin',
      `message:${messagesPath.replace(/\\/g, '/')}`,
      ...cliOptions,
      ...featureArgs,
    ];

    appendRunOutput(`Running ${selected.length} scenario(s) with ${threads} thread(s).\n`, 'extension');
    const child = spawn(java, args, { cwd: root, windowsHide: true });
    if (agentRun) {
      this.agentRuns.update(agentRun, 'running');
    }
    const decoder = new StringDecoder('utf8');
    let messageBuffer = '';
    let messageOffset = 0;
    let readInProgress = false;
    const astLinesByUri = new Map<string, Map<string, number>>();
    const pickleById = new Map<string, ScenarioRecord>();
    const testCaseById = new Map<string, RuntimeCase>();
    const startedById = new Map<string, RuntimeCase>();
    const startedItems = new Set<string>();
    const completedItems = new Set<string>();
    const rawEventLogging = config<boolean>('showMessages', false);
    const attachmentTasks: Promise<void>[] = [];
    const prettyHeadersWritten = new Set<string>();
    const activeTheme = vscode.window.activeColorTheme.kind;
    const outputTheme = activeTheme === vscode.ColorThemeKind.Light
      || activeTheme === vscode.ColorThemeKind.HighContrastLight
      ? 'light'
      : 'dark';

    const resolvePickle = (pickle: JsonRecord): ScenarioRecord | undefined => {
      const uri = asString(pickle.uri);
      const astNodeIds = Array.isArray(pickle.astNodeIds)
        ? pickle.astNodeIds.filter((id): id is string => typeof id === 'string')
        : [];
      if (!uri || !astNodeIds.length) {
        return undefined;
      }
      const normalized = normalizedUri(root, uri);
      const lines = astLinesByUri.get(normalized);
      const line = [...astNodeIds]
        .reverse()
        .map((id) => lines?.get(id))
        .find((candidate): candidate is number => candidate !== undefined);
      if (line !== undefined) {
        return selected.find((scenario) =>
          normalizedUri(root, scenario.uri.fsPath) === normalized && scenario.line === line);
      }
      const name = asString(pickle.name);
      const candidates = this.scenarioByName.get(`${normalized}|${name}`);
      return candidates?.find((scenario) => selected.some((item) => item.item.id === scenario.item.id));
    };

    const appendForScenario = (
      scenario: ScenarioRecord | undefined,
      text: string,
      testOutputText?: string,
    ): void => {
      if (!scenario) {
        return;
      }
      const style = scenarioOutputStyle(scenario.outputStyleIndex, outputTheme);
      const scenarioText = formatScenarioOutput(
        scenarioLogId(scenario),
        text,
        style.indentation,
      );
      let prettyText: string;
      if (text.startsWith('START ') && !prettyHeadersWritten.has(scenario.item.id)) {
        prettyHeadersWritten.add(scenario.item.id);
        prettyText = formatPrettyScenarioHeader(
          scenario.item.parent?.label ?? path.basename(scenario.uri.fsPath),
          scenario.name,
          scenario.line,
          style.indentation,
        );
      } else {
        prettyText = formatPrettyScenarioOutput(
          testOutputText ?? text,
          style.indentation,
        );
      }
      if (prettyText) {
        run.appendOutput(
          normalizeTestOutput(colorizeTestOutput(prettyText, style.color)),
          undefined,
          scenario.item,
        );
      }
      appendRunOutput(scenarioText, 'scenario');
    };

    const saveAttachment = async (attachment: JsonRecord, scenario?: ScenarioRecord): Promise<void> => {
      const body = asString(attachment.body);
      if (body === undefined) {
        return;
      }
      const mediaType = asString(attachment.mediaType) ?? 'application/octet-stream';
      const encoding = asString(attachment.contentEncoding);
      const testCaseStartedId = asString(attachment.testCaseStartedId);
      const record = testCaseStartedId ? startedById.get(testCaseStartedId) : undefined;
      const logText = mediaType === 'text/x.cucumber.log+plain';
      if (logText) {
        const text = encoding === 'BASE64'
          ? Buffer.from(body, 'base64').toString('utf8')
          : body;
        const owner = scenario ?? (
          record?.scenario
        );
        appendForScenario(owner, `LOG: ${text}\n`, `      LOG: ${text}\n`);
        return;
      }

      const attachmentRoot = this.context.storageUri
        ? this.context.storageUri.fsPath
        : temporaryDirectory;
      const attachmentDirectory = path.join(attachmentRoot, 'cucumber-attachments');
      await fs.mkdir(attachmentDirectory, { recursive: true });
      const preferredName = asString(attachment.fileName);
      const extension = mediaType.split('/')[1]?.replace(/[^a-zA-Z0-9.+-]/g, '') || 'bin';
      const fileName = `${Date.now()}-${Math.random().toString(16).slice(2)}-${preferredName
        ? path.basename(preferredName)
        : `attachment.${extension}`}`;
      const filePath = path.join(attachmentDirectory, fileName);
      const contents = encoding === 'BASE64' ? Buffer.from(body, 'base64') : Buffer.from(body);
      await fs.writeFile(filePath, contents);
      appendForScenario(
        scenario ?? record?.scenario,
        `Attachment (${mediaType}) saved to ${filePath}\n`,
        `    Attachment (${mediaType}) saved to ${filePath}\n`,
      );
    };

    const handleEnvelope = (envelope: JsonRecord): void => {
      // Map Cucumber Messages IDs and AST locations back to VS Code Test Items.
      const entry = getMessage(envelope);
      if (!entry) {
        return;
      }
      const [type, message] = entry;
      if (rawEventLogging) {
        appendRunOutput(`[Cucumber message] ${JSON.stringify(envelope)}\n`, 'extension');
      }

      if (type === 'gherkinDocument') {
        const uri = asString(message.uri);
        if (uri && message.feature) {
          const locations = new Map<string, number>();
          collectAstLines(message.feature, locations);
          astLinesByUri.set(normalizedUri(root, uri), locations);
        }
      } else if (type === 'pickle') {
        const scenario = resolvePickle(message);
        const id = asString(message.id);
        if (scenario && id) {
          pickleById.set(id, scenario);
        }
      } else if (type === 'testCase') {
        const id = asString(message.id);
        const pickleId = asString(message.pickleId);
        const scenario = pickleId ? pickleById.get(pickleId) : undefined;
        if (id && scenario) {
          const runtimeSteps = Array.isArray(message.testSteps) ? message.testSteps : [];
          const runtimeScenarioSteps = new Map<string, StepRecord>();
          let stepIndex = 0;
          runtimeSteps.forEach((runtimeStep) => {
            if (
              !isRecord(runtimeStep)
              || typeof runtimeStep.pickleStepId !== 'string'
              || typeof runtimeStep.id !== 'string'
            ) {
              return;
            }
            const step = scenario.steps[stepIndex++];
            if (step) {
              runtimeScenarioSteps.set(runtimeStep.id, step);
            }
          });
          testCaseById.set(id, {
            item: scenario.item,
            scenario,
            steps: runtimeScenarioSteps,
            status: 'PASSED',
            duration: 0,
            errors: [],
          });
        }
      } else if (type === 'testCaseStarted') {
        const id = asString(message.id);
        const testCaseId = asString(message.testCaseId);
        const testCase = testCaseId ? testCaseById.get(testCaseId) : undefined;
        if (id && testCase) {
          startedById.set(id, testCase);
          if (!startedItems.has(testCase.item.id)) {
            run.started(testCase.item);
            startedItems.add(testCase.item.id);
          }
          appendForScenario(
            testCase.scenario,
            `START ${testCase.scenario.name}\n`,
          );
        }
      } else if (type === 'testStepFinished') {
        const testCaseStartedId = asString(message.testCaseStartedId);
        const testStepId = asString(message.testStepId);
        const testCase = testCaseStartedId ? startedById.get(testCaseStartedId) : undefined;
        const step = testStepId ? testCase?.steps.get(testStepId) : undefined;
        if (testCase && isRecord(message.testStepResult)) {
          const resultStatus = asString(message.testStepResult.status) ?? 'UNKNOWN';
          const status = testStatus(resultStatus);
          const duration = durationMilliseconds(message.testStepResult.duration);
          if (status === 'failed' || (status === 'skipped' && testCase.status === 'PASSED')) {
            testCase.status = resultStatus;
          }
          testCase.duration += duration ?? 0;
          const exception = isRecord(message.testStepResult.exception)
            ? message.testStepResult.exception
            : undefined;
          const failureDetail = [
            asString(exception?.message),
            asString(exception?.stackTrace),
            asString(message.testStepResult.message),
          ].filter((part): part is string => Boolean(part)).join('\n');
          if (status === 'failed' && failureDetail) {
            testCase.errors.push(failureDetail);
          }
          if (step) {
            appendForScenario(
              testCase.scenario,
              `${resultStatus}: ${step.definition.keyword}${step.definition.name}${duration === undefined ? '' : ` (${duration.toFixed(1)} ms)`}\n`,
              formatPrettyStepResult(
                resultStatus,
                step.definition.keyword,
                step.definition.name,
                duration,
              ),
            );
          } else if (status === 'failed' && failureDetail) {
            appendForScenario(
              testCase.scenario,
              `Hook failed: ${failureDetail}\n`,
              `    Hook failed: ${failureDetail.replace(/\r\n|\r|\n/g, '\n    ')}\n`,
            );
          }
        }
      } else if (type === 'testCaseFinished') {
        const testCaseStartedId = asString(message.testCaseStartedId);
        const testCase = testCaseStartedId ? startedById.get(testCaseStartedId) : undefined;
        if (testCase) {
          const status = testStatus(testCase.status);
          const duration = testCase.duration;
          const detail = testCase.errors.join('\n')
            || `Scenario result: ${testCase.status}`;
          appendForScenario(
            testCase.scenario,
            `FINISH ${testCase.status} (${duration.toFixed(1)} ms)\n`,
            `  Result: ${testCase.status} (${duration.toFixed(1)} ms)\n`,
          );
          if (status === 'passed') {
            run.passed(testCase.item, duration);
          } else if (status === 'skipped') {
            run.skipped(testCase.item);
          } else {
            run.failed(testCase.item, new vscode.TestMessage(detail), duration);
            appendForScenario(
              testCase.scenario,
              `${detail}\n`,
              `      ${detail.replace(/\r\n|\r|\n/g, '\n      ')}\n`,
            );
          }
          completedItems.add(testCase.item.id);
        }
      } else if (type === 'attachment') {
        attachmentTasks.push(saveAttachment(message).catch((error: unknown) => {
          appendRunOutput(`Could not save Cucumber attachment: ${String(error)}\n`, 'extension');
        }));
      }
    };

    const processLine = (line: string): void => {
      if (!line.trim()) {
        return;
      }
      try {
        const envelope: unknown = JSON.parse(line);
        if (isRecord(envelope)) {
          if (agentRun) {
            this.agentRuns.append(agentRun, envelope);
          }
          handleEnvelope(envelope);
        }
      } catch (error) {
        appendRunOutput(`Could not parse Cucumber message: ${String(error)}\n`, 'extension');
      }
    };

    const drainMessages = async (): Promise<void> => {
      if (readInProgress) {
        return;
      }
      readInProgress = true;
      try {
        const stat = await fs.stat(messagesPath).catch(() => undefined);
        if (!stat || stat.size <= messageOffset) {
          return;
        }
        const handle = await fs.open(messagesPath, 'r');
        try {
          const buffer = Buffer.alloc(stat.size - messageOffset);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, messageOffset);
          messageOffset += bytesRead;
          messageBuffer += decoder.write(buffer.subarray(0, bytesRead));
          const lines = messageBuffer.split(/\r?\n/);
          messageBuffer = lines.pop() ?? '';
          lines.forEach(processLine);
        } finally {
          await handle.close();
        }
      } catch (error) {
        appendRunOutput(`Could not read Cucumber event stream: ${String(error)}\n`, 'extension');
      } finally {
        readInProgress = false;
      }
    };

    const polling = setInterval(() => void drainMessages(), 100);
    let cancellation: vscode.Disposable | undefined;
    if (token.isCancellationRequested) {
      child.kill();
    } else {
      cancellation = token.onCancellationRequested(() => child.kill());
    }
    child.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      appendRunOutput(text, 'stdout');
    });
    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      appendRunOutput(text, 'stderr');
    });

    let exitCode: number | null;
    try {
      exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolve(code));
      });
    } catch (error) {
      exitCode = null;
      const detail = error instanceof Error ? error.message : String(error);
      selected.forEach((scenario) => {
        if (!completedItems.has(scenario.item.id)) {
          run.failed(scenario.item, new vscode.TestMessage(`Could not start Java: ${detail}`));
          completedItems.add(scenario.item.id);
        }
      });
      if (agentRun) {
        this.agentRuns.update(agentRun, 'failed', `Could not start Java: ${detail}`);
      }
      void vscode.window.showErrorMessage(`Cucumber-JVM could not start Java: ${detail}`);
    } finally {
      cancellation?.dispose();
      clearInterval(polling);
      while (readInProgress) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await drainMessages();
      messageBuffer += decoder.end();
      if (messageBuffer.trim()) {
        processLine(messageBuffer);
      }
      await Promise.all(attachmentTasks);
    }

    if (token.isCancellationRequested) {
      for (const scenario of selected) {
        if (!completedItems.has(scenario.item.id)) {
          run.skipped(scenario.item);
          completedItems.add(scenario.item.id);
        }
      }
    } else {
      for (const scenario of selected) {
        if (!completedItems.has(scenario.item.id)) {
          const message = exitCode === 0
            ? 'Cucumber did not report a result for this scenario.'
            : `Cucumber CLI exited with code ${String(exitCode)}. See Cucumber-JVM output for details.`;
          if (exitCode === 0 && tags) {
            run.skipped(scenario.item);
          } else {
            run.failed(scenario.item, new vscode.TestMessage(message));
          }
          completedItems.add(scenario.item.id);
        }
      }
    }

    run.end();
    if (agentRun && agentRun.status !== 'failed') {
      this.agentRuns.update(
        agentRun,
        token.isCancellationRequested ? 'cancelled' : 'completed',
      );
    }
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new CucumberTestProvider(context);
  context.subscriptions.push(provider);
}

export function deactivate(): void {}
