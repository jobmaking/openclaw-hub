# Security

This is a trusted-operator interface, not an anonymous chatbot service. Gateway
credentials and device identities can authorize powerful agent actions. Keep
the default loopback listener or put a trusted HTTPS proxy/private network in
front of it. Set `BEHIND_PROXY=1` only when forwarded headers are overwritten by
that proxy and direct access is prevented.

- `data/` contains credentials and authorization state. Keep it private and backed up.
- Per-user conversation ACLs do not isolate gateway memory, workspace or tools.
  Use separate gateways and data directories for mutually untrusted users/tenants.
- The example disables workspace-file fallback; native downloads still require
  authorization. Do not mount secrets to resolve missing files.
- The initial random admin password appears in first-start logs. Protect logs
  and restrict user policies before giving anyone access.
- Client-specific Internet-facing hosting profiles are not included. Setting
  `PANEL_TENANT` fails closed in this edition.
- Skill review is an agent-wide administration privilege, not conversation access.
  Grant `canReviewSkills: true` only to trusted operators, together with an
  explicit `allowedAgents` list. An `own` conversation scope does not limit a
  skill decision to that user: it changes the allowed agent for all its users.
- Subscription quotas describe the configured agent/provider account shared by
  its authorized Hub users, not an individual user or conversation. Conversation
  token totals are separately scoped; account emails, tokens and billing costs
  are not exposed. Do not share an agent if its quota should remain private.
- Optional voice audio and generated speech are stored under `data/voice/`.
  Keep `data/` and `data/voice.json` private. The voice token and original/derived
  audio must not be committed, published or exposed through a proxy.
- Only configure loopback HTTP voice-service URLs. The Hub does not fall back to
  another machine, cloud provider or public endpoint.
- Projects and Work metadata are saved under `data/` with mode `0600` and are
  scoped to each authenticated account. They store references and annotations,
  not copies of messages. Back them up privately and never publish them.
- Optional reminders stay disabled unless the operator supplies private policy
  files (`data/hub-agenda.json` or `data/hub-agenda-chats.json`, mode `0600`).
  Reminder lines are removed from shared history, live streams and speech, but
  ordinary messages in a shared chat remain shared: do not place private content
  in a shared conversation. The optional connector requires a separate endpoint
  and per-agent secret file outside the workspace; no connector credentials or
  mailbox access are included.
- The internal support integration and its reserved session partition are
  not part of this edition. Every conversation authorized for an account stays
  in the general view; do not treat a hidden selector as an access boundary.

Report vulnerabilities privately using [GitHub security advisories](https://github.com/jobmaking/openclaw-hub/security/advisories/new),
not a public issue containing exploit details or secrets. No response-time or
support SLA is promised.
