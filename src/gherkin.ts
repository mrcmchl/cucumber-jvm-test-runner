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

    return {
      id: `${uri}:${line}`,
      name: pickle.name,
      line,
      ...(firstAstLine !== undefined && firstAstLine !== line
        ? { outlineLine: firstAstLine }
        : {}),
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
