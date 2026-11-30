# Cucumber JVM Test Explorer

A VS Code extension that discovers Gherkin scenarios in the Testing view and
runs them with Cucumber-JVM's CLI (`io.cucumber.core.cli.Main`).

The extension reads Cucumber's built-in `message` plugin output as NDJSON.
Features, scenarios, and their steps appear in Testing. The Run profile is
restricted to feature/scenario items tagged `cucumber-runnable`; step rows are
untagged, have no run profile, and don't receive separate test results. Per-step
statuses, durations, and text logs stream to the scenario's test output as
Cucumber events arrive, formatted as a readable feature/scenario/step hierarchy.
The shared **Cucumber-JVM** output channel retains scenario-name and source-line
prefixes so concurrent scenarios remain identifiable. Four indentation levels
distinguish concurrent scenarios: every entry for a given scenario uses the
same indentation and bold color, selected for the active light or dark theme.
Scenario start and finish markers make the interleaved event stream easier to
scan. No Debug or Coverage profiles are registered. Process stdout and stderr,
along with optional raw Cucumber Messages, also appear in that channel.
Attachments are saved under the extension's global storage directory. Set
`cucumberJvm.showMessages` to `true` to inspect every raw Cucumber Messages
envelope. Gutter decorations are reserved for runnable feature/scenario items;
display-only step rows have no source range and do not produce separate gutter
markers. Feature headers and Scenario Outline headers have runnable ranges;
each outline's examples remain individually runnable at their corresponding
Examples-table lines.

Feature discovery follows unsaved edits. After a brief pause, the extension
updates the positions of existing tests and marks results outdated when the
test's effective Gherkin changes. Pure line shifts preserve test identities
and results. If the editor contains invalid Gherkin, the feature shows the
parse error and its tests cannot start until the source is fixed.

Run and rerun resolve test positions against the saved feature files. If a
selected feature has unsaved edits, VS Code offers to save it before starting
Java. Scenario Outline example rows run individually. A result from an earlier
version is marked outdated if the test changed during the run.

## Use the tools from an agent

The extension contributes three VS Code Language Model Tools (VS Code 1.99 or
newer). Enable **Cucumber Run**, **Cucumber Get Results**, and
**Cucumber Get Output** in the agent's tool picker, or reference them as
`#cucumber_run`, `#cucumber_get_results`, and `#cucumber_get_output`.

- With no inputs, `cucumber_run` selects one test at the active editor cursor.
  Put the cursor on a scenario header, a scenario step, or an Examples data
  row. On an outline header or shared outline step, select an Examples data
  row first. Alternatively, pass `featurePath` and `line` to select a test
  explicitly. Use `featurePath` alone for a whole feature, or `all: true` for
  all discovered tests. VS Code asks for confirmation before either bulk run.
  An agent run is scoped to one workspace folder. A started run returns a
  `runId` and appears in Test Explorer.
- `cucumber_get_results` takes that `runId` and a `cursor` (start at `0`).
  It waits up to `waitMs` (default 1000 ms, maximum 5000 ms) when no new events
  are available, and returns up to 100 ordered Cucumber Messages envelopes.
  Pass the returned `cursor` into the next call; if `hasMore` is true, poll
  again immediately to drain the backlog. Continue until `running` is false
  and `hasMore` is false.
  The envelopes are unfiltered and include attachment/log payloads.
- `cucumber_get_output` takes the same `runId` and its own `cursor` (start at
  `0`). It returns output-channel text from that run, including scenario-prefixed
  step/log output, Java stdout/stderr, and optional raw Messages or extension
  diagnostics. Each chunk has a `source` label. Continue polling until
  `running` is false and `hasMore` is false.

Run events and output are retained in extension memory for the current VS Code
session. Use the results and output tools promptly while a run is active, and
keep polling until each reports completion.

## Develop the extension

1. Run `npm install`.
2. Open this folder in VS Code and press **F5**.
3. The Extension Development Host opens the sibling `CucumberJvmDemo` project.
   Configure its Java classpath (below), then open the Testing view and run a
   feature or scenario.

Run `npm test` to compile the extension and verify Gherkin discovery.

The Java test/glue classes must already be compiled. The extension requires
Java 17 or newer and a classpath containing those class files, the Cucumber-JVM
CLI and all runtime dependencies. It deliberately does not resolve dependencies
or compile Java sources.

## Code layout

See [Architecture overview](docs/ARCHITECTURE.md) for class diagrams,
runtime lifecycles, Cucumber Messages mapping, agent polling, and build flow.

- `src/extension.ts` registers the VS Code Test Controller, Test Run profile,
  file watchers, and Language Model tools. It coordinates discovery and converts
  Cucumber runtime events into Test Explorer results.
- `src/gherkin.ts` parses Gherkin source with Cucumber's Gherkin parser and
  compiles Scenario Outline examples into runnable scenario rows.
- `src/agentRuns.ts` stores agent-started run state, ordered Cucumber Messages
  events, completion status, and cursor-based event pages.
- `src/testOutput.ts` formats and colorizes scenario, step, and log output for
  the VS Code Test Results view and shared output channel.
- `test/*.test.cjs` verifies pagination, Gherkin discovery, and output formatting.

## Configure a Java workspace

Add settings to the Java project workspace's `.vscode/settings.json` (paths
are relative to the workspace root):

```json
{
  "cucumberJvm.java": "java",
  "cucumberJvm.classpath": [
    "${workspaceFolder}/target/test-classes",
    "${workspaceFolder}/target/classes",
    "${workspaceFolder}/lib/*"
  ],
  "cucumberJvm.features": [
    "src/test/resources/**/*.feature"
  ],
  "cucumberJvm.glue": [
    "com.example.demo"
  ],
  "cucumberJvm.threads": 4,
  "cucumberJvm.tags": "",
  "cucumberJvm.cliOptions": [],
  "cucumberJvm.showMessages": false
}
```

Put the required dependency JARs, including Cucumber-JVM, in `lib` or list
their paths individually. `cucumberJvm.classpath` must include the output
directories containing the already-compiled glue code. Ensure that
`io.cucumber.core.cli.Main` is available on that classpath.

`cucumberJvm.cliOptions` accepts additional Cucumber CLI arguments as separate
array entries, for example `["--dry-run"]`. Scenario outlines are discovered
as individual rows; selecting a row runs the feature at that row's source
line. Parallelism is controlled by `cucumberJvm.threads`.

## Supported event details

The Messages stream drives per-step and per-scenario status and duration,
failure details, Cucumber log attachments, and saved binary/text attachments.
Process stdout and stderr are shown in the **Cucumber-JVM** output channel.
