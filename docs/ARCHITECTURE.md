# Cucumber JVM VS Code Architecture

This document describes the classes, modules, runtime boundaries, and build flow
of the Cucumber JVM Test Explorer extension.

## System overview

```mermaid
flowchart LR
    VSCode[VS Code]
    TestAPI[VS Code Testing API]
    LM[VS Code Language Model Tools]
    Provider[CucumberTestProvider]
    Gherkin[Gherkin parser]
    AgentStore[AgentRunStore]
    Output[Test output formatter]
    Java[Java process]
    Cucumber[Cucumber-JVM CLI]
    Messages[NDJSON Messages stream]

    VSCode --> TestAPI
    VSCode --> LM
    TestAPI --> Provider
    LM --> Provider
    Provider --> Gherkin
    Provider --> AgentStore
    Provider --> Output
    Provider --> Java
    Java --> Cucumber
    Cucumber --> Messages
    Messages --> Provider
```

The extension has one main provider but delegates parsing, agent-run state, and
formatted test output into separate modules.

## Module and class overview

```mermaid
classDiagram
    direction LR

    class CucumberTestProvider {
        <<VS Code Disposable>>
        +constructor(context)
        +dispose()
        -refresh()
        -updateFeature()
        -selectedScenarios()
        -run()
        -invokeCucumberRun()
        -invokeCucumberGetResults()
        -waitForAgentRunUpdate()
    }

    class StepRecord {
        <<interface>>
        +ParsedStep definition
    }

    class ScenarioRecord {
        <<interface>>
        +TestItem item
        +Uri uri
        +number line
        +string name
        +number outputStyleIndex
        +StepRecord[] steps
    }

    class RuntimeCase {
        <<interface>>
        +TestItem item
        +ScenarioRecord scenario
        +Map steps
        +string status
        +number duration
        +string[] errors
    }

    class AgentRunStore {
        -Map runs
        +create()
        +get()
        +append()
        +update()
    }

    class AgentRun {
        <<interface>>
        +string id
        +AgentRunStatus status
        +number scenarioCount
        +AgentRunEvent[] events
        +AgentRunOutput[] output
        +string error
        +Set listeners
    }

    class AgentRunEvent {
        <<interface>>
        +number sequence
        +string timestamp
        +Record envelope
    }

    class AgentRunOutput {
        <<interface>>
        +number sequence
        +string timestamp
        +string source
        +string text
    }

    class ParsedFeature {
        <<interface>>
        +string name
        +number line
        +ParsedScenario[] scenarios
    }

    class ParsedScenario {
        <<interface>>
        +string id
        +string name
        +number line
        +number outlineLine
        +ParsedStep[] steps
    }

    class ParsedStep {
        <<interface>>
        +string id
        +string keyword
        +string name
        +number line
    }

    CucumberTestProvider *-- AgentRunStore
    CucumberTestProvider o-- ScenarioRecord : discovered scenarios
    CucumberTestProvider o-- RuntimeCase : active test cases
    ScenarioRecord *-- StepRecord
    RuntimeCase --> ScenarioRecord
    AgentRunStore *-- AgentRun
    AgentRun *-- AgentRunEvent
    AgentRun *-- AgentRunOutput
    ParsedFeature *-- ParsedScenario
    ParsedScenario *-- ParsedStep
```

## Source module responsibilities

```mermaid
flowchart TB
    subgraph Extension["src/extension.ts"]
        Provider[CucumberTestProvider]
        Discovery[Feature and scenario discovery]
        RunLifecycle[Test Run lifecycle]
        Messages[Cucumber Messages handler]
        AgentTools[Language Model tools]
        OutputTool[cucumber_get_output]
    end

    subgraph Gherkin["src/gherkin.ts"]
        ParseFeature[parseFeature]
        AST[Collect AST locations and keywords]
        Compile[Compile pickle scenarios]
    end

    subgraph Runs["src/agentRuns.ts"]
        Store[AgentRunStore]
        Paging[getAgentRunEventPage]
    end

    subgraph Formatting["src/testOutput.ts"]
        FormatOutput[Format scenario and step output]
        Normalize[Normalize line endings]
        Color[Apply theme colors]
    end

    Provider --> Discovery
    Provider --> RunLifecycle
    Provider --> Messages
    Provider --> AgentTools
    Provider --> OutputTool
    Discovery --> ParseFeature
    ParseFeature --> AST
    ParseFeature --> Compile
    AgentTools --> Store
    AgentTools --> Paging
    Messages --> FormatOutput
    Messages --> Normalize
    Messages --> Color
```

## Feature discovery lifecycle

```mermaid
sequenceDiagram
    actor User
    participant VSCode as VS Code
    participant Provider as CucumberTestProvider
    participant FS as Feature file / workspace
    participant Parser as gherkin.parseFeature
    participant Controller as VS Code TestController

    User->>VSCode: Open workspace or change feature
    VSCode->>Provider: Refresh, create, change, save, or close event
    Provider->>FS: Find feature globs or read feature source
    FS-->>Provider: Feature text
    Provider->>Parser: parseFeature(source, uri)
    Parser-->>Provider: ParsedFeature
    Provider->>Provider: Match scenarios by editor anchors and parsed identity
    Provider->>Controller: Update ranges and reconcile TestItems
    Controller-->>VSCode: Update Testing view
```

Changes are debounced for 150 ms per feature. The provider applies editor
changes to the last known source lines and then reconciles discovered tests.
Unambiguous parsed identities handle moves that cannot be tracked through
the edits. An identity belongs to a TestItem, while its range and execution
selector can change as the document changes. A fingerprint of each compiled
Cucumber test controls result invalidation.

## Test Run lifecycle

```mermaid
sequenceDiagram
    actor User
    participant Provider as CucumberTestProvider
    participant Controller as VS Code TestController
    participant Java as Java child process
    participant Cucumber as Cucumber-JVM CLI
    participant Stream as messages.ndjson

    User->>Provider: Start feature or scenario
    Provider->>Provider: Save selected features and resolve current selectors
    Provider->>Provider: Resolve workspace, classpath, glue, tags
    Provider->>Controller: Create TestRun
    Provider->>Controller: Enqueue selected scenarios

    Provider->>Java: Spawn java with Cucumber CLI arguments
    Java->>Cucumber: Start io.cucumber.core.cli.Main
    Cucumber->>Stream: Write Cucumber Messages envelopes

    loop Until process and stream settle
        Provider->>Stream: Poll NDJSON every 100 ms
        Provider->>Provider: Parse and dispatch each envelope
        Provider->>Controller: Started / passed / skipped / failed
    end

    Cucumber-->>Java: Exit
    Java-->>Provider: Close event
    Provider->>Stream: Final drain
    Provider->>Provider: Mark missing scenarios
    Provider->>Controller: End TestRun
```

## Cucumber Messages mapping

```mermaid
flowchart TD
    Envelope[NDJSON envelope]
    Envelope --> Identify[getMessage returns event type]

    Identify --> GherkinDoc[gherkinDocument]
    GherkinDoc --> AST[Map AST node IDs to source lines]

    Identify --> Pickle[pickle]
    Pickle --> Resolve[Resolve URI, AST line, and scenario name]
    Resolve --> PickleMap[Store pickle ID to ScenarioRecord]

    Identify --> TestCase[testCase]
    TestCase --> Runtime[Create RuntimeCase]
    Runtime --> StepMap[Map runtime step IDs to VS Code step items]

    Identify --> Started[testCaseStarted]
    Started --> VSStarted[Mark scenario started]

    Identify --> Finished[testStepFinished]
    Finished --> StepOutput[Update step status and duration]

    Identify --> CaseFinished[testCaseFinished]
    CaseFinished --> VSResult[Passed, skipped, or failed result]

    Identify --> Attachment[attachment]
    Attachment --> AttachmentOutput[Append log or save file]
```

Some Cucumber events do not map directly to a VS Code test result:

- `testStepStarted` is represented only by the scenario output stream.
- Hook failures may not belong to a normal parsed step and are reported separately.
- Attachments are saved or appended to scenario output.

## Agent tool flow

```mermaid
sequenceDiagram
    actor Agent
    participant Tool as cucumber_run
    participant Provider as CucumberTestProvider
    participant Store as AgentRunStore
    participant Run as VS Code Test Run
    participant Poll as cucumber_get_results
    participant Output as cucumber_get_output

    Agent->>Tool: Current test, explicit selector, or all: true
    Tool->>Provider: invokeCucumberRun
    Provider->>Provider: Settle discovery
    Provider->>Provider: Select matching scenarios
    Provider->>Provider: Confirm any bulk run in VS Code
    Provider->>Store: create(runId, scenarioCount)
    Provider->>Run: Start Test Run asynchronously
    Provider-->>Agent: runId, starting status, scenarioCount

    loop Poll until complete
        Agent->>Poll: runId and cursor
        Poll->>Provider: invokeCucumberGetResults
        Provider->>Provider: Wait for events or timeout
        Provider->>Store: getAgentRunEventPage
        Provider-->>Agent: status, events, cursor, hasMore
    end

    loop Read run output
        Agent->>Output: runId and output cursor
        Output->>Provider: invokeCucumberGetOutput
        Provider->>Provider: Wait for output or timeout
        Provider-->>Agent: source-tagged text chunks and cursor
    end
```

## Agent run paging

```mermaid
stateDiagram-v2
    [*] --> starting
    starting --> running
    running --> completed
    running --> failed
    running --> cancelled

    starting --> failed
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
```

Events are stored as numbered sequences, beginning with 1. Cursor-based paging
uses the last returned event sequence as the next cursor. The agent keeps polling
until `running` is false and `hasMore` is false.

```mermaid
flowchart LR
    Start[cursor 0]
    Page1[Events 1 to 100]
    Cursor100[cursor 100]
    Page2[Events 101 to 200]
    Cursor200[cursor 200]
    Final[No unread events]

    Start --> Page1
    Page1 --> Cursor100
    Cursor100 --> Page2
    Page2 --> Cursor200
    Cursor200 --> Final
```

## Build and test flow

```mermaid
flowchart LR
    TS[TypeScript sources]
    TSC[tsc -p ./]
    OUT[out JavaScript]
    NodeTests[Node test runner]
    NPM[npm test]
    VSCodeDebug[VS Code Extension Host]

    TS --> TSC
    TSC --> OUT
    NPM --> TSC
    TSC --> NodeTests
    OUT --> VSCodeDebug
    VSCodeDebug --> JavaWorkspace[Configured Java workspace]
```

The package scripts are:

- `npm run compile` — compile TypeScript into `out/`
- `npm test` — compile and execute the Node test files
- `npm run watch` — incrementally compile during development

```mermaid
sequenceDiagram
    participant Developer
    participant npm
    participant tsc
    participant out as out/
    participant Node as node --test

    Developer->>npm: npm test
    npm->>tsc: compile
    tsc->>out: Emit JavaScript and source maps
    npm->>Node: Run test/*.test.cjs
    Node-->>Developer: Test results
```

## Key runtime data flow

```mermaid
erDiagram
    FEATURE ||--o{ SCENARIO : contains
    SCENARIO ||--o{ STEP : contains
    SCENARIO ||--o| RUNTIME_CASE : becomes
    RUNTIME_CASE ||--o{ RUNTIME_STEP : contains
    AGENT_RUN ||--o{ AGENT_EVENT : records
    AGENT_RUN ||--o{ AGENT_OUTPUT : captures

    FEATURE {
        string uri
        string name
    }

    SCENARIO {
        string id
        string name
        number line
    }

    STEP {
        string id
        string keyword
        string name
        number line
    }

    RUNTIME_CASE {
        string status
        number duration
        string[] errors
    }

    RUNTIME_STEP {
        string cucumberStepId
        string status
        number duration
    }

    AGENT_RUN {
        string id
        string status
        number scenarioCount
    }

    AGENT_EVENT {
        number sequence
        string timestamp
        object envelope
    }

    AGENT_OUTPUT {
        number sequence
        string timestamp
        string source
        string text
    }
```
