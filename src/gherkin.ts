/**
 * Gherkin parsing helpers that turn feature source into VS Code test scenarios.
 */
import {
  AstBuilder,
  compile,
  GherkinClassicTokenMatcher,
  Parser,
} from '@cucumber/gherkin';

export interface ParsedStep {
  id: string;
  keyword: string;
  name: string;
  line?: number;
}

export interface ParsedScenario {
  id: string;
  name: string;
  line: number;
  outlineLine?: number;
  outlineName?: string;
  outlineKey?: string;
  identity: string;
  fingerprint: string;
  steps: ParsedStep[];
}

export interface ParsedFeature {
  name: string;
  line?: number;
  scenarios: ParsedScenario[];
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null;
}

function collectLocations(value: unknown, locations: Map<string, number>): void {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectLocations(entry, locations));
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
    locations.set(value.id, value.location.line);
  }
  Object.values(value).forEach((entry) => collectLocations(entry, locations));
}

function collectStepKeywords(value: unknown, keywords: Map<string, string>): void {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectStepKeywords(entry, keywords));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  if (typeof value.id === 'string' && typeof value.keyword === 'string') {
    keywords.set(value.id, value.keyword);
  }
  Object.values(value).forEach((entry) => collectStepKeywords(entry, keywords));
}

/** Parses a feature and compiles its scenarios, including Scenario Outline rows. */
export function parseFeature(source: string, uri: string): ParsedFeature {
  let nextId = 0;
  const newId = (): string => `feature-${nextId++}`;
  const parser = new Parser(
    new AstBuilder(newId),
    new GherkinClassicTokenMatcher(),
  );
  const document = parser.parse(source);
  const locations = new Map<string, number>();
  const keywords = new Map<string, string>();
  collectLocations(document, locations);
  collectStepKeywords(document, keywords);

  type Scenario = NonNullable<NonNullable<typeof document.feature>['children'][number]['scenario']>;
  const scenarioKeys = new Map<string, { scenario: Scenario; key: string }>();
  const rows = new Map<string, { block: string; values: string[] }>();
  const collectScenario = (scenario: Scenario, rule: string | undefined): void => {
    const key = JSON.stringify([rule, scenario.name]);
    scenarioKeys.set(scenario.id, { scenario, key });
    for (const examples of scenario.examples) {
      const block = JSON.stringify([examples.name, examples.tableHeader?.cells.map((cell) => cell.value)]);
      for (const row of examples.tableBody) {
        rows.set(row.id, { block, values: row.cells.map((cell) => cell.value) });
      }
    }
  };
  for (const child of document.feature?.children ?? []) {
    if (child.scenario) {
      collectScenario(child.scenario, undefined);
    }
    for (const ruleChild of child.rule?.children ?? []) {
      if (ruleChild.scenario) {
        collectScenario(ruleChild.scenario, child.rule?.name);
      }
    }
  }

  const scenarios = compile(document, uri, newId).map((pickle) => {
    const lineIds = pickle.astNodeIds;
    const firstAstLine = lineIds
      .map((id) => locations.get(id))
      .find((candidate): candidate is number => candidate !== undefined);
    const line = [...lineIds]
      .reverse()
      .map((id) => locations.get(id))
      .find((candidate): candidate is number => candidate !== undefined);
    if (line === undefined) {
      throw new Error(`Could not locate scenario "${pickle.name}" in ${uri}`);
    }

    const owner = scenarioKeys.get(lineIds[0]);
    const row = rows.get(lineIds[1]);
    const fingerprint = JSON.stringify([
      pickle.name,
      pickle.tags.map((tag) => tag.name).sort(),
      row?.values,
      pickle.steps.map((step) => [step.type, step.text, step.argument]),
    ]);
    return {
      id: `${uri}:${line}`,
      name: pickle.name,
      line,
      ...(firstAstLine !== undefined && firstAstLine !== line
        ? { outlineLine: firstAstLine, outlineName: owner?.scenario.name, outlineKey: owner?.key }
        : {}),
      identity: JSON.stringify([owner?.key, row]),
      fingerprint,
      steps: pickle.steps.map((step, index) => {
        const stepLine = step.astNodeIds
          .map((id) => locations.get(id))
          .find((candidate): candidate is number => candidate !== undefined);
        const keyword = step.astNodeIds
          .map((id) => keywords.get(id))
          .find((candidate): candidate is string => candidate !== undefined) ?? '';
        return {
          id: `${uri}:${line}:step:${index}`,
          keyword,
          name: step.text,
          line: stepLine,
        };
      }),
    };
  });

  return {
    name: document.feature?.name ?? uri.split(/[\\/]/).pop() ?? uri,
    line: document.feature?.location.line,
    scenarios,
  };
}

/** Resolve only a single executable test at the cursor. Shared outline steps select no row. */
export function scenarioAtLine(scenarios: readonly ParsedScenario[], line: number): ParsedScenario | undefined {
  const matches = scenarios.filter((scenario) => scenario.line === line
    || (scenario.outlineLine === undefined && line > scenario.line
      && scenario.steps.some((step) => step.line === line)));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Reuse a previous identity only when the match is unique on both sides. */
export function matchByIdentity(
  previous: readonly ParsedScenario[],
  current: readonly ParsedScenario[],
  anchored: ReadonlyMap<ParsedScenario, ParsedScenario> = new Map(),
): Map<ParsedScenario, ParsedScenario> {
  const matches = new Map<ParsedScenario, ParsedScenario>();
  const used = new Set<ParsedScenario>();
  const match = (before: ParsedScenario, after: ParsedScenario): void => {
    if (!used.has(before) && !matches.has(after)) {
      matches.set(after, before);
      used.add(before);
    }
  };
  for (const [after, before] of anchored) {
    if (before.fingerprint === after.fingerprint) {
      match(before, after);
    }
  }
  const index = (
    entries: readonly ParsedScenario[],
    key: (scenario: ParsedScenario) => string,
  ): Map<string, ParsedScenario[]> => {
    const result = new Map<string, ParsedScenario[]>();
    for (const entry of entries) {
      const value = key(entry);
      const nearby = result.get(value) ?? [];
      nearby.push(entry);
      result.set(value, nearby);
    }
    return result;
  };
  const matchUnique = (key: (scenario: ParsedScenario) => string): void => {
    const before = index(previous, key);
    for (const [value, after] of index(current, key)) {
      const old = before.get(value);
      if (old?.length === 1 && after.length === 1) {
        match(old[0], after[0]);
      }
    }
  };
  matchUnique((scenario) => JSON.stringify([scenario.identity, scenario.fingerprint]));
  for (const [after, before] of anchored) {
    match(before, after);
  }
  matchUnique((scenario) => scenario.identity);
  return matches;
}
