# Installing the swarming-with-llm4ts skill

[SKILL.md](SKILL.md) teaches a coding harness to split work into waves of
llm4ts units: one brief per unit, one git worktree per writing unit, then
wait, read verdicts and plan the next wave.

`llm4ts setup <harness>` installs it together with the llm4ts MCP server,
for claude, codex, agy, pi, opencode and gemini. `--print` shows what it
would write; run it again after an llm4ts upgrade to refresh the skill.

In Claude Code it is also a plugin: `/plugin marketplace add
riccardomerolla/llm4ts`, then `/plugin install
swarming-with-llm4ts@llm4ts-skills`. The plugin carries the skill only;
the MCP server still comes from `llm4ts setup claude`.
