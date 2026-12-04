import type { ScheduledChannelAgentRunEvent } from "@eldstad/protocol";
import { OpenAIResponsesModel, type ModelRequest } from "@openai/agents";

type Event = Omit<ScheduledChannelAgentRunEvent, "id" | "at">;
type Outcome = NonNullable<Event["outcome"]>;
type Finish = (outcome: Outcome, page?: Event["page"]) => Promise<void>;

export class AgentRunTrace {
  private turn = 0;

  constructor(private readonly record: (event: Event) => Promise<void>) {}

  startModel() {
    return this.start(++this.turn);
  }

  startTool(tool: string) {
    return this.start(this.turn, tool);
  }

  private async start(turn: number, tool?: string): Promise<Finish> {
    const started = performance.now();
    const scope = tool ? { turn, tool } : { turn };
    await this.record({ type: tool ? "tool_started" : "model_started", ...scope });
    return (outcome, page) => this.record({
      type: tool ? "tool_finished" : "model_finished", ...scope,
      outcome, durationMs: Math.round(performance.now() - started),
      ...(page && { page }),
    });
  }
}

export async function observeAgentTool<Result>(
  trace: AgentRunTrace | undefined, tool: string,
  execute: (markOutcome: (outcome: Outcome, page?: Event["page"]) => void) => Promise<Result>,
): Promise<Result> {
  const finish = await trace?.startTool(tool);
  let outcome: Outcome = "succeeded";
  let page: Event["page"];
  try {
    return await execute((value, details) => { outcome = value; page = details; });
  } catch (error) {
    outcome = "failed";
    throw error;
  } finally {
    await finish?.(outcome, page);
  }
}

export class TracedResponsesModel extends OpenAIResponsesModel {
  constructor(client: ConstructorParameters<typeof OpenAIResponsesModel>[0], model: string,
    private readonly trace: AgentRunTrace) {
    super(client, model);
  }

  override async *getStreamedResponse(request: ModelRequest) {
    const finish = await this.trace.startModel();
    const searches = new Map<string, Finish>();
    let completed = false;
    try {
      for await (const event of super.getStreamedResponse(request)) {
        completed ||= event.type === "response_done";
        const raw = event.type === "model" ? event.event : undefined;
        if (raw && typeof raw === "object" && "type" in raw && "item_id" in raw && typeof raw.item_id === "string") {
          if (raw.type === "response.web_search_call.in_progress" && !searches.has(raw.item_id)) {
            searches.set(raw.item_id, await this.trace.startTool("web_search"));
          } else if (raw.type === "response.web_search_call.completed") {
            const finishSearch = searches.get(raw.item_id);
            if (finishSearch) {
              await finishSearch("succeeded");
              searches.delete(raw.item_id);
            }
          }
        }
        yield event;
      }
    } finally {
      for (const finishSearch of searches.values()) await finishSearch("failed");
      await finish(completed ? "succeeded" : "failed");
    }
  }
}
