# Units

An outer harness hands llm4ts one small change on a typed brief. `llm4ts unit` writes red tests, codes, runs the gates, the review lenses and the judge in the checkout it is given, and ends with a result file and an exit code: 0 accepted, 2 question, 3 failed, 4 no verdict. A `review` unit reads commits and ends 0 pass or 1 fail; an `explore` unit ends 0 answered with file and line anchors. Over `llm4ts mcp --allow-run` the same units start with `start_unit`/`start_units` and finish through `units_wait`. `llm4ts setup <harness>` installs that server and the swarming skill in a harness.

## Sub-features

- `unit-accepted` ends a `code` unit with one commit on the checkout's branch and exit 0.
- `unit-dirty` ends a `handBack: dirty` unit with its changes uncommitted and no commit.
- `unit-question` ends a unit whose judge stays below the bar with exit 2 and the question.
- `unit-answer` resumes the same brief from `--answer` without new red tests, to a commit.
- `unit-final` returns a finished unit's result again without calling an agent.
- `unit-refused` exits 4 on another brief under the same id, under `LLM4TS_UNIT`, and on a malformed call.
- `unit-drop` removes `.llm4ts/units/<id>/` and nothing else.
- `unit-env` starts every agent with `LLM4TS_UNIT` set to the unit's id.
- `unit-review` passes a commit range with exit 0 and fails one that adds `// unsafe` with exit 1, the checkout unchanged.
- `unit-explore` answers with an anchor at `README.md:1`, exit 0.
- `unit-mcp` starts two code units in two worktrees with `start_units` and waits for both with `units_wait`; a path that is not a worktree is refused.
- `setup` prints each harness's entry with `--print`, writes into the sandbox HOME, and changes nothing the second time.

## How to get to it (user POV)

- Run `llm4ts unit --brief <file> [--answer <file>] [--json] [--repo <path>]` in the checkout.
- Run `llm4ts run unit -- --brief <file>`.
- Run `llm4ts unit --drop <id>`.
- Call `start_unit`, `start_units`, `units_wait`, `unit_result` on `llm4ts mcp --stdio --allow-run`.
- Run `llm4ts setup <harness> [--print] [--force] [--repo <path>]`.

## Driving it with verify.sh

Preconditions:

- The baseline in [README.md](./README.md) holds.
- `$V stub $R unit` installed the stub agent.
- `S=$($V path $R sandbox)`; the brief is `$S/brief.json`, outside the repository: `{"kind":"code","id":"multiply","goal":"Add a multiply function to calc.mjs","acceptance":["multiply(3, 4) returns 12","multiply(5, 0) returns 0"],"owned":["calc.mjs","calc.test.mjs"],"gates":[["node","--test"]],"coder":"claude"}`.

- **Accepted.** Run `$V cli $R unit-accepted -- unit --brief $S/brief.json --json`. Exit `0`. Stdout is the result JSON with `"verdict": "accepted"`, a `commit`, `"frozen": ["calc.test.mjs"]` and `judge` in `cost.byAgent`. `$V snapshot $R unit-accepted` shows one commit named after the goal on `main` and an empty `git status`.
- **Env.** `sort $S/home/unit-env.log | uniq -c` shows only `multiply`.
- **Final.** Run the same command again under a new label. Exit `0`, stdout says `already accepted; nothing runs`, and the log has no new commit.
- **Refused.** Change the goal in a copy of the brief and run it: exit `4`, stderr `ran on another brief`. Run with `LLM4TS_UNIT=outer` before `--`: exit `4`, stderr `a unit cannot launch units`.
- **Dirty.** In a fresh run, add `"handBack":"dirty"` to the brief. Exit `0`, stdout `left uncommitted: calc.mjs, calc.test.mjs`, the snapshot shows only `init` in the log.
- **Question.** In a fresh run, put `(strict review)` in the goal and `"limits":{"fixRounds":1}`. Exit `2`, stdout `question (judge)` with the judge's finding; no commit.
- **Answer.** Write any text to `$S/answer.txt` and run the same brief with `--answer $S/answer.txt`. Exit `0`, stdout has no `criterion [multiply#1]: red` line (the red phase did not run again), and the log shows one commit.
- **Drop.** Run `unit --drop multiply`. Exit `0`; `.llm4ts/units/` no longer holds `multiply`.
- **Review.** After an accepted unit, write `$S/review.json` as `{"kind":"review","id":"review-1","commits":"HEAD~1..HEAD","coder":"claude"}` and run it with `--json`. Exit `0`, `"verdict": "pass"`, `reviewed.files` lists `calc.mjs`; `git status --porcelain` is empty before and after. Append `// unsafe` to `calc.mjs`, commit it, and run a review with id `review-2` on `HEAD`: exit `1`, stdout `(review): fail` and `adversarial: a line is marked unsafe`.
- **Explore.** `{"kind":"explore","id":"where","question":"What does the README say?","coder":"claude"}`: exit `0`, `"verdict": "answered"`, one anchor at `README.md` line `1`.
- **MCP.** Make two worktrees of the sandbox repo (`git -C $(R repo) worktree add ../wt-a -b unit/a`, the same for `wt-b`) and a script `[{"call":"start_units","arguments":{"units":[{"path":"<wt-a>","brief":{…"id":"mul-a"…}},{"path":"<wt-b>","brief":{…"id":"mul-b"…}}]}},{"waitAll":true},{"call":"start_unit","arguments":{"path":"/tmp","brief":{…}},"expectError":true}]` with the code brief's fields. Run `$V mcp $R unit-mcp -- <script>`. Exit `0`; two `units_wait` lines settle `accepted`; the last call answers `UnknownCheckout`. `git -C <wt-a> log --oneline` and `<wt-b>` each show one new commit.
- **Setup.** `$V cli $R setup-print-<harness> -- setup <harness> --print` for each of claude, codex, agy, pi, opencode, gemini: exit `0`, the entry printed, nothing under the sandbox HOME. Then `setup claude --repo <repo>` twice: the first exit `0` with `add`, the second `unchanged` for both lines and no file newer than the first run.

## Gotchas

- `llm4ts unit` takes no `--roster`; set `LLM4TS_ROSTER=none` before `--` when a machine has a global roster. The sandbox `HOME` has none.
- Keep the brief and the answer outside the repository: a new unit refuses a checkout with uncommitted files.
- `git status` after a dirty unit shows ` A` for its files: llm4ts diffs with `git add --intent-to-add`, so the files are listed, not staged.
- The stub judges `(strict review)` briefs below the bar until `calc.mjs` carries `// answered`, which the coder writes only when its prompt carries the answer.
- A review or explore unit refuses a coder whose harness does not enforce read-only (cursor); the stub is `claude`, which does.
- `$V mcp` passes `--repo <sandbox repo>`; the worktree paths in the script are absolute and must be the ones `git worktree list` prints (on macOS a temp path under `/var` is listed as `/private/var`; the server resolves links, so either works).
- `units_wait` returns one unit at a time; `waitAll` in the script calls it again with the runs still pending.
