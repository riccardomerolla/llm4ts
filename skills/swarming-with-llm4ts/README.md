# Installing the swarming-with-llm4ts skill

[SKILL.md](SKILL.md) teaches a coding harness to split work into waves of
llm4ts units: one brief per unit, one git worktree per writing unit, then
wait, read verdicts and plan the next wave.

A harness needs two things: the llm4ts MCP server, which runs
`llm4ts mcp --stdio --allow-run`, and the skill. There are two routes to
install them. Use one route per harness.

- The plugin. This folder is a plugin for Claude Code, Codex, agy, Gemini
  CLI, pi and opencode. The harness installs, lists, updates and removes it
  with its own commands. Prefer it.
- `llm4ts setup <harness>`. It writes the server entry where the harness
  reads its MCP servers and copies the skill. Use it when you want no
  checkout for Gemini CLI or pi, or a server entry with `--repo`.

## Before you install

Install llm4ts so that `llm4ts` is on your `PATH`:

```bash
npm install -g @llm4ts/shell
```

The server serves the repositories listed in `~/.config/llm4ts/mcp.json`,
and it does not start without that file. Write it:

```json
{ "repos": [{ "id": "app", "path": "/path/to/app" }] }
```

The plugin's server reads only this file. `llm4ts setup --repo <path>`
puts a repository in the entry instead.

## Install the plugin

Claude Code and Codex read the marketplace at the root of this repository:

```bash
claude plugin marketplace add riccardomerolla/llm4ts
claude plugin install swarming-with-llm4ts@llm4ts-skills
```

```bash
codex plugin marketplace add riccardomerolla/llm4ts
codex plugin add swarming-with-llm4ts@llm4ts-skills
```

Claude Code lists the server as `plugin:swarming-with-llm4ts:llm4ts` and
the skill as `swarming-with-llm4ts:swarming-with-llm4ts`.

agy and opencode install this folder from GitHub. agy converts it from its
Gemini CLI extension:

```bash
agy plugin install https://github.com/riccardomerolla/llm4ts/tree/main/skills/swarming-with-llm4ts
```

```bash
opencode plugin add 'github:riccardomerolla/llm4ts#main::path:skills/swarming-with-llm4ts'
```

Gemini CLI and pi install a git repository only from its root, so they
install this folder from a checkout:

```bash
git clone https://github.com/riccardomerolla/llm4ts
gemini extensions install ./llm4ts/skills/swarming-with-llm4ts
pi install ./llm4ts/skills/swarming-with-llm4ts
```

pi loads the folder in place, so `git pull` updates it. Gemini CLI copies
it. Use `gemini extensions link` instead of `install` to follow the
checkout.

## Install with llm4ts setup

```bash
llm4ts setup <harness>
```

The harness is one of claude, codex, agy, pi, opencode or gemini.
`--print` shows what setup would write. Run setup again after an llm4ts
upgrade to refresh the skill.

When the harness has the plugin installed, setup writes nothing and says
that the plugin supplies the server and the skill. If setup wrote an entry
or the skill before you installed the plugin, it names them and exits 1.
Remove them, so that the plugin's server and skill are the only ones.

## Files in this folder

`SKILL.md`, this README and `.claude-plugin/plugin.json` are written by
hand. `scripts/sync-shell-flows.mjs` writes the other files from
`packages/shell/src/HarnessPlugin.ts`, and a test fails when they drift:

- `.mcp.json`, for Claude Code and Codex
- `gemini-extension.json`, for Gemini CLI and agy
- `package.json`, `pi.js` and `opencode.js`, for pi and opencode
- `skills/swarming-with-llm4ts/SKILL.md`, a copy of the skill, where every
  format but Claude Code's reads a plugin's skills
