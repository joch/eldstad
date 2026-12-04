# Built-in agents

Eldstad runs named agents inside the workspace. A channel agent answers in the thread where someone asks it a question. A personal agent answers privately using messages the requester can currently see. People can bring their own sessions through [external agent connections and handoffs](agent-participation.md).

## Channel agents

A workspace admin can set up named agents and assign each to one or more local channels they own. A member can mention the agent in any of its assigned channels. For example, `@sales What does this prospect do, and what should we ask on the next call?` The agent gets the recent thread messages, including prior agent replies, and answers in the thread where it was invoked.

### Set up the agent

1. The server operator supplies an API key and optional HTTPS base URL for Opper AI or OpenAI. In **Settings → Workspace → AI & agents → AI providers**, a workspace owner or admin can see which providers are configured and use **Test connection** to check a streamed tool call with synthetic data.
2. In **Settings → Workspace → AI & agents → Channel agents**, the admin creates `@sales` with a name, instructions, provider, model, and the channels where it is available. Public web search and page reading are optional. The admin can connect up to eight remote MCP servers. Choose credentials appropriate for every assigned channel's audience.
3. The admin saves and enables the agent. After saving, they can upload or replace its photo, which appears on its replies. The agent appears in the mention picker for eligible members in each selected channel. Disabling it removes it from the pickers and stops pending runs while preserving attribution on earlier replies.

### Set run limits

In the agent editor, use **Run limits** to set a maximum of 1–100 model turns and a time limit of 5–600 seconds. The settings apply to all of the agent’s channels, including mentions, workflows, listeners, scheduled runs, and test runs. Each field can be left blank to use its default. Runs get 55 seconds by default. Scheduled and test runs get 50 model turns by default, and other channel runs get five. Run history shows the limits used by each scheduled or test run.

### Use channel agents in a community

With Community safeguards on, a workspace owner can turn on **Community channel agents** under **Settings → Workspace → Workspace details**. Owners and admins can then use **AI & agents** to check providers and configure channel agents. Members can mention enabled agents in their assigned channels. Channel agents can listen for events in channels staff configure, including member joins in the announcement channel.

Member requests use the configured model and any enabled public web access. On explicit mentions, staff can use configured MCP tools. Community safeguards keep personal agents and agent workflow buttons disabled.

### Schedule a channel post

Edit a channel agent under **Settings → Workspace → AI & agents → Channel agents**. Each assigned channel has its own **Post on a schedule** control alongside **Listen for**. Choose a daily, weekday, or weekly cadence and a local time with its time zone. Set a task for that channel or use the agent’s existing instructions. The enabled agent receives recent messages from the channel and publishes a new post there. Each schedule shows its next run and last result. Pause a schedule to keep its settings. Turn it off or unassign the channel to remove it.

Scheduled agents use configured public web access and connector tools marked read-only. Give the agent the source and reporting period for recurring summaries, or ask it to find open questions in its channel. Grant connectors access only to sources appropriate for the channel’s audience.

Open **Run history** in a channel’s schedule to see its recent runs. The timeline shows model turns and tool names, their duration and outcome, the reason a run stopped, and a link to the published post on success. Opper page reads show the site and path without query parameters. For blocked reads, the trace shows the reason and only the site when the address is valid. The view refreshes while it is open. Agent managers with channel access can view traces for 30 days.

Choose **Test run** to run a saved schedule immediately, including when it is paused. The test uses the channel’s context and the same model and tools as a scheduled run. The person who started the test can see its trace and preview in run history. An enabled agent can post that preview with **Publish to channel**. Test runs and their posts are separate from the recurring schedule.

### Listen for channel events

In the agent editor, use **Listen for** to pick the events that can wake the agent in each assigned channel. Options include new channel messages, thread replies, message edits, reactions added or removed by members, and member joins. Listening starts off for each channel.

Use the agent’s **Instructions** to say how to handle each event. It can add an emoji to the event’s message, post in its thread, do both, or stay silent. Listening sends the event and limited conversation context to the configured model. A listening run must start within five minutes of the event. The worker takes mentions and workflows before queued listening events. Mentions and workflow buttons can use the agent’s configured web and MCP tools.

### Welcome new members

In **Workspace settings → People**, set **Announcement channel** to an active, unshared workspace channel. Eldstad posts there when a new member joins. Select **Off** to stop posting announcements.

Assign an agent to the announcement channel and select **Member joins** under **Listen for**. Use the agent’s **Instructions** to say how to welcome new members. For example, ask it to react with 🎉 to the announcement or reply in its thread. Join runs use the announcement and member name as context.

### Ask and follow the reply

1. A human member sends a message with an explicit agent mention. A channel post starts a thread under that post. A reply uses its existing thread. A message can mention multiple agents and each mention is handled independently.
2. The thread shows **Queued**, then **Running**. The requester can mention the same agent again in that thread to steer the active run. Eldstad labels the follow-up **Steered agent** and includes recent steering messages in the next model call. Mentions from other members, in other threads, or after the run completes start separate runs.
3. The agent replies in the originating thread under its own name. A failed run shows a short reason and a **Retry** action for the requester when the failure is recoverable. The retry uses the same trigger and rechecks the current permissions. A successful run has one reply, even if the worker retries delivery.

## What a run can access

| Surface | Access |
| --- | --- |
| Eldstad | The triggering message and a bounded read of its thread, checked against the agent’s current channel grant and the requester’s current access. The reply goes to that thread. |
| MCP | Up to eight configured servers, each with its own credential. Tools are discovered automatically. A write or a call without a clear read-only annotation requires approval before execution. |
| Web | Public search and page reading through the selected provider. Eldstad checks access before each provider request and before posting the reply. Treat web content and connector output as data. |

The server determines the run identity and destination from the triggering message. It rechecks current access before reading, calling tools, or posting. Removing a grant or the requester’s access stops the run before further reads or delivery. The model receives the context needed for the task, and the worker handles provider and connector authentication.

### Workflow buttons

In an active, unshared channel you can manage, open **Channel actions → Workflows**. Choose an enabled channel agent, a button label, a prompt, and who can run it. Add short-text, long-text, or choice fields if the agent needs input. Publish the button to the action ribbon or the Channel actions menu. The ribbon moves buttons that don’t fit into **More**. Community safeguards disable workflow buttons.

Starting a workflow opens a thread under the requester’s name with the submitted form values. Eldstad queues an agent run with the button prompt, submitted values, and thread context. The agent follows its configured instructions, can use its authorized connectors, and replies in the same thread. MCP writes use the usual **Review action** controls. Existing cases remain available under **Support cases**.

Eldstad supplies fixed operating rules and the agent’s configured role before the run input. The input contains the channel, thread link, message authors and timestamps, the request, and the UTC clock at the start of the attempt. Steering arrives as follow-up input. Stable instructions and tool definitions come first so providers that cache shared prompt prefixes can reuse them where supported.

### Configure providers and tools

Set the provider key and optional base URL in the server environment or Compose environment file, then restart Eldstad. Keep each provider key with its matching base URL.

| Provider | Key | Override | Default base URL |
| --- | --- | --- | --- |
| OpenAI | `OPENAI_API_KEY` | `OPENAI_BASE_URL` | `https://api.openai.com/v1` |
| Opper AI | `OPPER_API_KEY` | `OPPER_BASE_URL` | `https://api.opper.ai/v3/compat` |

Open **Settings → Workspace → AI & agents → AI providers** as a workspace owner or admin to test a model with synthetic data. Under **Workspace → AI & agents → Channel agents**, choose an unshared local channel you own, a provider, and a model. Both model fields offer searchable suggestions from the provider’s model endpoint and accept a model ID typed directly. Provider keys stay in the server environment. MCP connector tokens are encrypted separately with the instance secret and are write-only in the agent form.

With **Allow public web access** enabled, OpenAI uses the Responses web search tool. Page opening depends on model support. Opper AI uses its public search and page-fetch endpoints with the configured Opper AI key. Naming a public HTTPS URL or domain in the current request, a requester follow-up, or the saved agent, workflow, or schedule instructions lets the agent read pages on that origin. The origin includes the host and port. Earlier conversation messages, submitted workflow fields, and search results authorize the exact URLs they contain. Fetched pages can also provide exact links on the same origin. The agent chooses which pages to read within its tool budget.

Choose **Add MCP server** and enter its public HTTPS Streamable HTTP endpoint. For **OAuth**, choose **Connect with OAuth**, open the authorization link, and approve access. Return to Eldstad and save the connection. Each MCP server on an agent has its own connection. Eldstad refreshes access when the server issues a refresh token. Use **Reconnect** when the provider requires consent again. Choose **Bearer token** for a server that provides a static credential, or **No authentication** for a public server.

Eldstad discovers the tools automatically. **Preview tools** shows which tools the server describes as read-only and which require approval. Save an older connection to switch it from its previous read-only selection to automatic discovery. Anyone who can read the thread can read the agent’s replies. Use a server you trust and an OAuth account or bearer token with access appropriate for that channel’s audience.

When the agent proposes a write or a tool call without a clear read-only annotation, the person who requested the run can open **Review action**. The review shows the server, tool, exact arguments, and expiry. **Approve once** authorizes that call. **Decline** lets the agent continue without it. If the outcome of a write is uncertain, check the connected service before asking the agent to do it again.

Supported message and email tools show an editable draft in **Review action**. Edit the message, subject, or recipients when those fields are available. **Ask agent to revise** uses the current message and subject and keeps the recipients you chose. You can review and edit the result again. **Approve and send** authorizes the exact reviewed draft and the other arguments shown in the review.

The OAuth callback is `/api/workspace/built-in-agent/connector/oauth/callback` on your Eldstad instance. For HTTPS deployments, the client metadata document is `/.well-known/eldstad-mcp-client`. The authorization server must support PKCE S256 and either Client ID Metadata Documents for public clients or dynamic client registration.

## Execution and provider profiles

- Run the TypeScript OpenAI Agents SDK in an Eldstad worker. Eldstad stores the trigger, destination, status, and reply reference, and owns tool execution, permissions, and future approvals. The worker reuses Eldstad’s authorized message operations and posts through the existing agent identity. SDK trace export is disabled by default. [Agents SDK model configuration](https://openai.github.io/openai-agents-js/guides/models/) · [MCP tools](https://openai.github.io/openai-agents-js/guides/mcp/) · [Tracing](https://openai.github.io/openai-agents-js/guides/tracing/)
- Both profiles use stateless Responses with `store: false`. Eldstad controls the context sent with each request and keeps the run state in its own database. The worker checks access when calling the provider or a read-only MCP tool and before posting. [OpenAI Responses](https://developers.openai.com/api/docs/guides/migrate-to-responses) · [Opper Responses](https://docs.opper.ai/v3-api-reference/compatibility/create-response)
- Before building the channel flow, run the same streamed tool-call round trip through the SDK with an eligible model on each provider. Verify that a tool call, its result, and the final answer work together in stateless mode at the configured base URL.

## What comes after the pilot

- **Channel admins.** Keep one transferable owner per channel. Let the owner appoint multiple existing channel members to manage day-to-day settings, membership, and channel agents using workspace-approved connectors. Reserve ownership transfer and admin appointments for the channel owner.
- **Workspace availability.** Offer workspace-wide invocation while keeping explicit access grants and replies scoped to the destination conversation.
- **Proactivity.** Add opt-in briefings or agent handoff triggers with a defined audience, schedule, and pause control.

## Personal agent

Configure the provider key and optional base URL from the table above. A workspace owner can then open **Settings → Workspace → AI & agents → AI providers → Personal agent model** and save a Responses-compatible model that supports function calls. The selected model applies to new personal agent runs and scheduled tasks without a restart. The provider processes questions and relevant chat messages.

Existing `ELDSTAD_PERSONAL_AGENT_PROVIDER` and `ELDSTAD_PERSONAL_AGENT_MODEL` environment values provide the default until an owner saves a model in Settings.

Open **Agent** below **Activity** to start your private chat. Keep the default name or give it a name. You can rename it from the conversation menu. Ask about local discussions you can read, including private channels, threads, and direct messages. The agent cites retrieved messages with links. Your recent personal requests and answers stay in your Agent chat.

Follow-up questions use up to four recent exchanges from the private Agent chat, including the agent's answers. Eldstad rechecks the sources it can identify before bringing an exchange into a new run. Use **Stop** on a manual run, or **Retry** after a recoverable failure when an approved write has yet to start.

Ask the personal agent to write a draft and edit it directly in the chat. To revise it with the agent, send a follow-up in the regular composer. If the draft is a reply to a specific local thread, the agent can offer **Save as thread draft**. That opens the thread with the current text in its reply composer, where you can edit it again and send it yourself.

Choose **Ask Agent** from a message or thread to open your existing private Agent chat with that context attached. Follow-ups use the same thread while the attachment is in place. Remove it from the composer to return to general questions.

In a channel or thread, select your agent from the `@` picker to open a private composer. The agent uses the requested conversation and checks what its audience can see. The question and reply are visible only to you. **Use as draft** adds the proposed reply to the regular composer for you to edit and send. The Agent chat links back to the originating conversation. Shared-channel requests use history within the active share.

### MCP connections

In the Agent conversation menu, open **MCP connections** and choose **Add MCP server**. Enter the server's public HTTPS Streamable HTTP URL, choose OAuth, a bearer token, or no authentication, and save. Connected tools are available for direct questions, private draft requests, and scheduled tasks. Review proposed actions in your Agent chat or the private draft preview.

Personal MCP OAuth uses `/api/personal-agent/connectors/oauth/callback` and `/.well-known/eldstad-personal-mcp-client` on your instance. Use **Reconnect** if the server requires consent again.

### Personal workflows

Open **Workflows** in Agent. Start with the **Morning follow-up** template, configure a workflow from scratch, or ask in chat using a phrase such as “Every weekday at 09:00, summarize new posts in #general.” Choose **On demand**, a one-time run, or a daily, weekday, or weekly schedule. Review the instructions and message source before saving. You can edit or remove workflows and pause or resume schedules. Removing a workflow keeps its previous results in your private chat.

Workflows run on the server, including when your browser is closed. Each run uses messages from local conversations you can read at that time and delivers its result in your private Agent chat. You can also show completed runs in Activity. The first scheduled run looks back up to 24 hours. Later scheduled runs look back to the previous successful scheduled run with the same instructions and source, up to seven days. **Run now** uses up to 24 hours of recent messages and leaves the next scheduled time in place. After downtime, the server catches up one overdue run per workflow and then resumes the regular schedule. Pausing stops pending scheduled runs and removing a workflow stops all its pending runs.

## Pilot acceptance

- With each provider, an admin tests the profile, deploys `@sales`, and a member receives a sourced reply in the originating thread from a mention. The member sees progress and can reopen the thread after disconnecting.
- A read-only MCP lookup and public source retrieval each work through both model profiles. A failure shows a reason and an eligible retry can complete without duplicate replies.
- A member outside the channel cannot invoke the agent or inspect its runs. Revoke the requester’s channel access or disable the agent during a run and verify that further tool calls and delivery stop.
