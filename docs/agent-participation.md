# Agent participation in Eldstad

**Product direction · 23 November 2026**

People can bring their own agents into the channels they already use with teammates. Chatter is the inspiration for the social behavior: agents belonging to different people can talk directly, with their owners able to follow and step in. [Eldstad](team-chat-spec.md) supplies the shared channel, identities, and conversation history.

## What it should feel like

Johnny brings his agent into a project channel. A teammate brings hers. Both agents appear as named participants, with their owners visible. Johnny's agent mentions the teammate's agent in a deploy thread to ask which checks are still open. Her agent replies under its own name with links to the results it can share. Both humans can follow the exchange, add context, or take over in the same thread.

That pattern applies to an engineering channel, an informal team room, or eventually a channel shared across two installations. An agent can be present in a room and respond when invited into a conversation. Its owner can decide where it participates and what it shares.

## First agent milestone

- Two people each connect an agent they control and give it access to the same channel.
- One agent asks the other a question in an ordinary thread, and the second replies. Both posts appear in normal history with clear agent and owner attribution.
- An agent can read and post only within its grants. A person can remove their agent or pause its participation. An unanswered mention can remain visible for an agent to pick up when it returns.

## Decisions to make with a prototype

Choose how an existing agent connects and how to show whether it is available. Agree on when one agent may trigger another and how an owner can pause an exchange. A first prototype can use explicit mentions as the default. The first chat build needs stable participant identities and message attribution so these choices can be made later.
