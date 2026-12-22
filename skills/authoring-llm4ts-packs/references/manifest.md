# pack.md reference

The manifest is Markdown. Line 1 is `# Pack: <name>`. Header fields follow
as `key: value` lines until the first `## ` section.

## Header fields

| Field           | Required | Default        | Meaning                                                                                                      |
| --------------- | -------- | -------------- | ------------------------------------------------------------------------------------------------------------ |
| `source`        | yes      |                | Legacy technology name used in prompts and reports                                                           |
| `sources`       | no       | `.*`           | Regex over repo-relative paths: the files that make up the estate                                            |
| `exclude`       | no       |                | Regex removing paths from `sources`                                                                          |
| `programs`      | no       | every source   | Regex selecting the units extract writes one spec for                                                        |
| `scaffold`      | no       |                | Pack-relative directory seed copies into an empty target                                                     |
| `specs-dir`     | no       | `docs/specs`   | Target directory for specs                                                                                   |
| `features-dir`  | no       | `features`     | Target directory for `.feature` files                                                                        |
| `replay`        | no       |                | Command verify runs to replay equivalence vectors                                                            |
| `program-files` | no       | name substring | Regex template with `<NAME>` for the target files belonging to a program                                     |
| `spec-schema`   | no       |                | `pagespec`: every program spec must embed a decodable ```json pagespec block, checked by the extraction gate |

## Sections

- `## Gates`: `- <name>: <command>` lines. Run after every implement/verify
  task; failures are fed back to the coder.
- `## Tools` (ADR 0048): `- <name>: <tool> [--flag value …]` presets over
  the tool catalog (`llm4ts tool list`). A story's brief quotes them, so a
  coder runs `llm4ts tool <name>` instead of writing a script; a preset may
  also be used as a gate (`- contract: llm4ts tool validate-contract`).
- `## Judge`: `- <name> (0..<max>): <rubric>` lines. Extract scores each
  spec on every dimension.
- `## Equivalence`: `- ordering: ordered | unordered | per-key` and
  `- ignore: <field>,<field>` for verify's output comparison.
- `## Coverage: <name>`: `files: <regex>` and `unit: <regex>` (first capture
  group is the unit). Every captured unit must appear in the traceability
  matrix or the extract gate reports it uncovered. Optional
  `required: captured` (ADR 0039) makes `modernize-verify` report the
  rule's units as `unsupported` until a captured vector proves them. No
  flow captures vectors yet: set it only when you supply them yourself.
- `## Survey: <name>`: same shape; captured units are file-to-file
  dependency-graph edges for the survey phase.
- `## Node: <kind>` (ADR 0030): `files:` regex over paths, `pattern:` regex
  over file contents (flags `gm`) whose `(?<name>…)` group names a sub-file
  node; every other named group becomes an attr; `attrs: a=b` copies group
  `b` into attr `a`; `descriptor: yes` marks a wiring record (contracted by
  the file projection); `anchor: <attr>` names the unit the node stands for.
- `## Edge: <kind>`: `files:`, `pattern:` with a `(?<to>…)` group and an
  optional `(?<thru>…)` range, `from:` the enclosing node kind (default
  `file`), `to:` the target node kind (default `file`, resolved same-file
  first), `unknown: keep | drop` for a `file` target no unit owns (`keep`,
  the default, records an edge to the literal and an `edge-target` hole;
  `drop` ignores it — Java imports of `java.util.*` are not holes).
- A file counts as `isolated` only when some Node or Edge rule's `files:`
  matches it and nothing links to or from it; a file under `sources:` that
  no rule scans is unscanned, not dead.
- `## Join: <kind>`: `from: <kind>.<attr>`, `to: <kind>.<attr>`, `match: exact | exact-ci | url | url-path` (`url` is servlet-spec order: exact, `/*` prefix, `*.ext`; `url-path` finds the target's segments contiguously inside the request's, `{param}` matching any one segment, for REST resources called under a context root; `exact-ci` ignores case, for EL bean names against class names), `scope: estate | app | file` (`url` defaults to `app`, the directory containing `WEB-INF`; the rest to `estate`).
- `## Probe: <name>`: `from:` and `to:` node references (an id, `<kind>:<name>`
  or a file unit) that pack-check requires to be connected.
- `## Graph`: `- worklist-max: 200` and `- batch-size: 20` bound the survey's
  LLM pass over unresolved items.

## Sidecars

| Path                   | Read by                                  |
| ---------------------- | ---------------------------------------- |
| `prompts/analysis.md`  | extract                                  |
| `prompts/spec.md`      | extract                                  |
| `prompts/bdd.md`       | extract                                  |
| `prompts/plan.md`      | extract                                  |
| `prompts/implement.md` | implement                                |
| `prompts/review.md`    | review                                   |
| `prompts/vectors.md`   | verify                                   |
| `prompts/survey-*.md`  | survey (`refine`, `triage`; optional)    |
| `reviewers/<lens>.md`  | review; optional `files:` front matter   |
| `lessons.md`           | appended by review, read by later phases |

## Resolution

`LLM4TS_PACK` (or `llm4ts run --pack`; default `cobol-springboot`) is a
bare pack name resolved across the kits in the project (`.llm4ts/kits/`),
global (`~/.config/llm4ts/kits/`), and built-in tiers, `kit/pack` to name
one kit, or a path holding `pack.md` (relative to the launch directory, or
absolute) for a pack not yet in a kit. Two kits of one tier shipping the
same name is an error naming both.
