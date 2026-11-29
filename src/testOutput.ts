/**
 * Formatting and coloring helpers for VS Code Test Results and output channels.
 */
export function normalizeTestOutput(output: string): string {
  return output.replace(/\r\n|\r|\n/g, '\r\n');
}

export function formatScenarioOutput(id: string, output: string, indentation = 1): string {
  if (!output) {
    return '';
  }
  const hasTrailingNewline = /(?:\r\n|\r|\n)$/.test(output);
  const lines = output.split(/\r\n|\r|\n/);
  if (hasTrailingNewline) {
    lines.pop();
  }
  const indent = '  '.repeat(Math.max(0, Math.min(3, indentation)));
  const prefixed = lines.map((line) => `${indent}[${id}] ${line}`).join('\n');
  return hasTrailingNewline ? `${prefixed}\n` : prefixed;
}

export function formatPrettyScenarioHeader(
  featureName: string,
  scenarioName: string,
  line: number,
  indentation = 0,
): string {
  const outerIndent = '  '.repeat(Math.max(0, Math.min(3, indentation)));
  return `${outerIndent}Feature: ${featureName}\n\n${outerIndent}  Scenario: ${scenarioName} (line ${line})\n`;
}

export function formatPrettyScenarioOutput(output: string, indentation = 0): string {
  if (!output) {
    return '';
  }
  const hasTrailingNewline = /(?:\r\n|\r|\n)$/.test(output);
  const lines = output.split(/\r\n|\r|\n/);
  if (hasTrailingNewline) {
    lines.pop();
  }
  const outerIndent = '  '.repeat(Math.max(0, Math.min(3, indentation)));
  const formatted = lines.map((line) => (line ? `${outerIndent}${line}` : '')).join('\n');
  return hasTrailingNewline ? `${formatted}\n` : formatted;
}

export function formatPrettyStepResult(
  status: string,
  keyword: string,
  stepName: string,
  duration?: number,
): string {
  const elapsed = duration === undefined ? '' : ` (${duration.toFixed(1)} ms)`;
  return `    ${keyword}${stepName}\n      ${status}${elapsed}\n`;
}

export function colorizeTestOutput(output: string, color: string): string {
  if (!output) {
    return '';
  }
  const hasTrailingNewline = /(?:\r\n|\r|\n)$/.test(output);
  const lines = output.split(/\r\n|\r|\n/);
  if (hasTrailingNewline) {
    lines.pop();
  }
  const colorized = lines.map((line) => `\u001b[1;38;2;${color}m${line}\u001b[0m`).join('\n');
  return hasTrailingNewline ? `${colorized}\n` : colorized;
}

export function scenarioOutputStyle(
  index: number,
  theme: 'light' | 'dark',
): { indentation: number; color: string } {
  const palettes = {
    light: ['0;90;158', '23;107;39', '122;86;0', '122;62;157'],
    dark: ['79;193;255', '137;209;133', '229;192;123', '197;134;192'],
  };
  const slot = ((Math.trunc(index) % 4) + 4) % 4;
  return {
    indentation: slot,
    color: palettes[theme][slot],
  };
}
