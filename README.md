# Heimdall

Heimdall is a CLI for building deterministic agentic workflows from YAML.

AI agents are powerful, but the process around them is often implicit. Planning gets skipped, validation drifts, feedback is handled inconsistently, and handoffs miss team standards.

Heimdall makes that process explicit. User-defined workflows describe the phases, gates, feedback loops, artifacts, and completion criteria that guide agentic work. Agents provide the intelligence; Heimdall owns the structure.

## Why Heimdall?

- **Deterministic structure** - YAML workflows define phases, gates, and artifacts.
- **First-class feedback loops** - Review, validation, correction, and retry paths are part of the workflow model.
- **PR-ready workflows** - Teams can model paths from ticket or issue intake through implementation, validation, review, and PR creation.
- **Complex process modeling** - Heimdall is built for workflows with branching, iteration, and explicit handoffs, not just linear agent prompts.

## Installation

Heimdall ships as a self-contained binary for macOS (Apple silicon and Intel), Linux (x64 and arm64), and Windows (x64) — no Node.js required.

Agent nodes run through [Claude Code](https://github.com/anthropics/claude-code), so the binary needs Claude Code installed and `claude` on your `PATH`. To use a `claude` that isn't on `PATH`, set `claudeCodeExecutable` in your heimdall config file or the `HEIMDALL_CLAUDE_CODE_EXECUTABLE` environment variable to its path. The npm package bundles its own Claude Code and doesn't need this.

### Requirements

Heimdall has no external dependencies. Some optional features require additional tools on your `PATH`.

#### Worktree isolation

- `git` >= 2.36

### Homebrew (macOS)

```sh
brew tap heimdallops/heimdall
brew install heimdall
```

Or install in one step:

```sh
brew install heimdallops/heimdall/heimdall
```

### Shell installer (Linux and macOS)

Detects your platform, downloads the matching archive from the latest release, verifies its checksum, and installs to `/usr/local/bin`:

```sh
curl -fsSL https://github.com/heimdallops/heimdall/releases/latest/download/install.sh | bash
```

Pin a version or change the install directory with environment variables:

```sh
curl -fsSL https://github.com/heimdallops/heimdall/releases/latest/download/install.sh | VERSION=0.0.2 INSTALL_DIR=~/.local/bin bash
```

### Manual download (including Windows)

1. Download the archive for your platform from the [releases page](https://github.com/heimdallops/heimdall/releases) — `heimdall-<os>-<arch>.tar.gz` (`heimdall-windows-x64.zip` on Windows).
2. Extract it. Each archive contains a single `heimdall` binary (`heimdall.exe` on Windows).
3. Move the binary somewhere on your `PATH`.

Every release includes a `checksums.txt` if you want to verify the download.

### npm

Requires Node.js 24.

```sh
npm install -g @heimdallops/heimdall
```

Or run without installing:

```sh
npx @heimdallops/heimdall --help
```

### Verify the installation

```sh
heimdall --version
```

User-facing commands are not documented here yet.

## Usage

### `heimdall run <file>`

Executes a workflow YAML file.

```
heimdall run <file> [--input key=value]...
```

**Arguments**

| Argument | Description                                         |
| -------- | --------------------------------------------------- |
| `<file>` | Path to a workflow YAML file (relative or absolute) |

**Options**

| Option                    | Description                                                    |
| ------------------------- | -------------------------------------------------------------- |
| `-i, --input <key=value>` | Pass a runtime input to the workflow. Repeatable.              |
| `--approve`               | Automatically approve every approval gate without prompting    |
| `--json`                  | Suppress progress output; write a single JSON result to stdout |
| `--quiet`                 | Suppress progress output; still prints final success/failure   |
| `--verbose`               | Show additional detail for each node                           |

**Examples**

Run a workflow with no inputs:

```sh
heimdall run deploy.yaml
```

Pass runtime inputs (repeatable):

```sh
heimdall run deploy.yaml --input env=production --input region=us-east-1
```

Machine-readable output:

```sh
heimdall run deploy.yaml --json
# {"success":true}
```

**Exit codes**

| Code  | Meaning                                                                                                      |
| ----- | ------------------------------------------------------------------------------------------------------------ |
| `0`   | Workflow completed successfully                                                                              |
| `1`   | An unexpected error occurred                                                                                 |
| `2`   | Bad invocation — missing file, unknown/invalid/missing input, or invalid YAML — or run cancelled by a signal |
| `3`   | Reserved — application configuration error                                                                   |
| `4`   | Reserved — authentication error                                                                              |
| `5`   | Workflow configuration error — unreadable file or invalid workflow graph                                     |
| `6`   | Workflow ran but failed                                                                                      |
| `130` | Force quit by a second signal (SIGINT) — cleanup skipped                                                     |
| `143` | Force quit by a second signal (SIGTERM) — cleanup skipped                                                    |

**Cancelling a run**

Ctrl-C or SIGTERM cancels the run, as does closing the terminal on Linux and macOS: Heimdall stops the running steps, runs cleanup and exits `2`. A second Ctrl-C or SIGTERM force quits without cleanup.

On Linux and macOS, a cancelled `bash` step and the processes it started receive SIGTERM; if the step is still running 5 seconds later, all of them are killed. On Windows, only bash itself is stopped. `bash` steps cannot read from the terminal, so use an approval gate for human input.

**Workflow YAML**

A minimal workflow requires `name` and at least one node:

```yaml
name: hello
nodes:
  - id: greet
    bash: echo "Hello, world!"
```

Workflows can declare typed inputs with optional defaults:

```yaml
name: deploy
inputs:
  env:
    type: string
    description: Target environment
  region:
    type: string
    default: us-east-1
nodes:
  - id: run_deploy
    bash: ./scripts/deploy.sh ${{ inputs.env }} ${{ inputs.region }}
```

Nodes can depend on each other and use the output of prior nodes:

```yaml
name: pipeline
nodes:
  - id: build
    bash: |
      npm run build
      echo -n "dist/" > "$HEIMDALL_OUTPUT"
  - id: test
    depends_on: [build]
    bash: echo "Testing output at ${{ self.needs.build.output }}"
```

Approval gates pause execution and prompt the user before continuing:

```yaml
name: guarded-deploy
nodes:
  - id: confirm
    approval:
      message: Deploy to production?
      exit_on_no: true
  - id: deploy
    depends_on: [confirm]
    bash: ./deploy.sh
```
