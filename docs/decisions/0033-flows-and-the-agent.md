# 0033 Flows and the agent: flows stay data, the agent brings judgment where a flow asks for it

Date: 2026-11-21. Status: accepted for the direction, by the owner's statement of that day; the details are proposed.

## Context

The owner said the Workspace Agent should work with the workspace's automation, for instance deciding when a flow that was set up should run, and asked how to design the agent so that everyone's running at once is not too heavy ([requirements-workspace-agent.md](../requirements-workspace-agent.md), version 1.1). Flows are data, a starter and steps, run as their owner ([design/automation.md](../design/automation.md)). The alternatives were:

- the agent replaces flows: a person describes what they want and the agent does it each time, with no definition kept;
- flows call a model in AI steps only, and the agent stays apart from them;
- flows stay data, and the agent can be a flow's starter and a step, proposes flows, and answers approvals by rule.

## Decision

1. **Flows stay data, the agent brings judgment.** A flow keeps running the same way every time, readable, versioned and checked against the registry. The agent is a starter kind (a condition in words, the sources it watches, a window) and a step kind (a task in words, the tools it may use, the shape of its answer), proposes flows for work its person repeats, and answers approvals its person's rules let it. It never turns a flow on by itself.
2. **Judgment is asked only when something changed.** The engine asks the agent about an agent starter only when a watched event arrives, so a flow that waits costs nothing; the agent's answer is yes, no, or a time inside the window, with its reasons and sources in the activity list.
3. **The same autonomy everywhere.** What a flow's run does on the agent's decision follows the agent's autonomy (decision 0032): what reaches others runs only where its person's rules allow it, and waits as a proposal otherwise.
4. **Load is model calls, kept down by design.** Agents are woken tasks, not processes; rules first, the fast model next, the main model last; work common to many people done once for the organization; bursts taken together and schedules spread; conversations before background on every queue; budgets per agent and shares per organization. The detail is in [design/copilot.md](../design/copilot.md#8-many-agents-at-once).

## Consequences

- The roadmap gets WA4, the agent and flows, after F3 (durable runs) and WA2 (proactive runs).
- The automation design lists the agent starter and step and describes how the engine and the agent meet; the Copilot design describes running many agents at once.
- WSA-054 to WSA-057 hold the design to numbers, and a load test with a simulated model proves them before each release.
- A small deployment runs everything in one process; a larger one adds worker machines, with no change of design.
