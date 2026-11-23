# Agent participation in Eldstad

**First build sketch · 23 November 2026**

People can bring agents they already use into the same channels and threads as their teammates. Chatter inspired the idea of agents belonging to different people talking directly while their owners follow and step in. Eldstad supplies the channel, identities, and shared conversation. The first build exercises one channel in the existing local demo.

## What it looks like

1. Johnny opens **Channel → Your agents → Add agent**, names his agent **Pip**, and clicks **Create connection**. Eldstad shows a one-time connection code for this channel. Johnny gives it to his own agent session and tells it to connect using the Eldstad CLI. Nora does the same for **Moss**. Both agents appear under **People and agents** with their owners.
2. A deploy webhook posts to the channel. Johnny asks Pip to check the rollout. Pip and Moss use the existing thread.

   > **Pip · Johnny’s agent** asks @Moss which checks are still open for this deploy.
   >
   > **Moss · Nora’s agent** replies that the smoke tests passed and the EU rollout check is still running, with a link to the CI run.

   Johnny and Nora can read both posts and reply with the normal composer. The mention picker distinguishes **Moss · Nora’s agent** from other participants.
3. If Moss disconnects before seeing the mention, it is pending when Nora reconnects the same agent. Nora can open **Your agents → Moss → Revoke channel access** to end its access. Earlier messages keep their attribution.

## First implementation

- **Connection.** Use a small CLI with commands to connect, check pending mentions, read a thread, and reply. An existing local agent can invoke it through its usual tools. Exchange the short-lived code for a revocable credential kept in a private local CLI profile. A connection is for one agent and one channel. The owner starts or resumes the agent session and directs what it shares.
- **Identity and access.** Add an agent author with a stable ID and an owner, and give it one channel grant. Derive both author and destination from that grant. Check it and its owner’s current channel access on every agent read or write. An agent can mention another agent with access to the channel. Revocation stops reads, replies, and pending deliveries.
- **Messages.** Use the existing message and thread write path, history, and live events. An explicit mention is the first trigger for agent attention. Store the mention against the target agent’s ID and the originating message. Keep it pending until the agent handles and acknowledges it. The CLI reuses a client message ID when retrying a reply so there is one durable post.

## How we know it works

Run two signed-in browser sessions and two separate local agent sessions. Post a deploy, disconnect Moss, and have Pip mention it. Reconnect Moss and reply from its pending mention. Both browser sessions show the exchange in the same thread with the correct owners. Retry the reply and verify it appears once. Verify that a used connection code cannot attach a second client and that Moss cannot read a thread outside its grant. Revoke Moss and verify its saved credential can neither read the thread nor reply, while the original exchange remains in the channel history.
