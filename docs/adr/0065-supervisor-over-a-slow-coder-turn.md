# ADR 0065: The Supervisor Reads a Coder Turn That Runs Long

Status: Accepted · Date: 2026-12-03 · Extends ADR 0027, ADR 0063

## Context

The supervisor (ADR 0063, 0064) acts at two moments: when a story has
failed, and when a review round did not shrink its findings. Both come
after the coder has finished its turns. A weaker coder loses most of its
time earlier, inside one turn: it runs the whole suite again and again,
explores without editing, fights its tools, or rebuilds what another story
already provides. Nothing looked at a turn while it ran. The stall guard
(ADR 0027 decision 11) ends a turn that repeats one identical tool call or
goes silent, and that is all it can see.

A headless coding agent cannot be spoken to in the middle of a turn: it is
a process given one prompt, and its answer is the end of the stream.

## Decision

1. **A coder turn that runs long is shown to the supervisor.** Every turn
   of a story's coder seat is watched. When one has run
   `LLM4TS_SUPERVISOR_SLOW_MINUTES` (default 15; 0 watches no turn), the
   supervisor is shown the turn's last forty steps (each tool call with
   its arguments, whether it failed, and the coder's own words), how long
   the turn has run and how many tool calls it made, the story, what the
   other stories provide, and the tail of the story's findings log.
2. **It answers with advice or with nothing.** Nothing lets the turn run
   on, and it is shown again after as long. The supervisor is told that a
   restart costs the coder its train of thought and that a turn which is
   merely slow is to be left alone.
3. **Advice ends the turn and starts it again.** The turn's process is
   interrupted, and the same seat is asked again with the same prompt and,
   after it, a note: the turn was stopped, the work is in the working tree
   and is to be continued and not redone, and the supervisor's advice.
   This is the only way advice reaches a headless agent, and what the
   coder had changed is not lost: it is in the story's worktree.
4. **It cannot loop.** One story's turns are shown at most three times and
   restarted at most twice, counted across all the story's turns. A
   supervisor that fails to answer lets the turn run on.
5. **It is said and recorded.** A restart is a `SupervisorActed` event
   (`advised`) on the story's lane, so the watch views count it, and the
   advice is appended to the story's findings log, where the judge, a
   later failure's supervisor and `epic-retro` read it.
6. **One seam.** `superviseSlowTurns` wraps the coder seat when a story is
   seated, so task turns, fix turns, the red phase and the perimeter
   repair are all watched without knowing it. `StorySupervisorShape` gains
   an optional `onSlowTurn`; `StoriesOptions` gains `slowTurn`, provided as
   tuning.

## Consequences

- A long turn costs one read-only supervisor call per interval, three per
  story at most. A turn that ends in time costs nothing.
- A restarted turn loses the usage the harness would have reported at its
  end, so the cost ledger undercounts it. Its tool calls were already on
  the lane and in the transcript.
- A wrong restart costs a coder its context for that turn, not its work.
  The two-restart limit bounds it.
- The reviewers, the judge, the rescue and a side task's coder (ADR 0034)
  are not watched: only the story's own coder seat.
- The stall guard is unchanged and still ends a turn outright; the two can
  both be on.

## Considered and left out

- **Delivering the advice at the next turn.** A stuck turn may not end, and
  when it does the advice is about work already done.
- **Ending the turn without asking.** A time limit cannot tell a slow build
  from a stuck agent; the supervisor reading the steps can.
- **Steering the live session.** Some harnesses accept a message mid-turn;
  most the roster uses do not, and the flow would behave differently per
  executor.
