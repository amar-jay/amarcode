# Issues

## 1. Keep remote voice audio off the daemon tunnel

A remote daemon does not transcribe: it relays each recording to Amarcode's transcription gateway, so audio crossed the tunnel and then the internet again after the user stopped speaking. Remote connections are also not persistent (one connection per RPC), so streaming audio over them is a poor fit.

In remote mode, the client sends the recording straight to the gateway, with recognition hints fetched from the daemon ahead of time, and sends the daemon only the transcript. Sending audio to the daemon remains the fallback when the gateway is unreachable or the daemon predates `transcription_hints`. Local desktop voice is unchanged.

The client uploads Ogg/Opus (WebCodecs, 24 kb/s, about a tenth of WAV) where the runtime can encode it, verified in Chromium and WebKitGTK 2.52, and WAV elsewhere. The daemon fallback stays WAV, so a gateway model that rejects Opus still recovers.

Next: confirm the AssemblyAI fallback model accepts Opus, check Safari, and compare end-of-speech to first useful audio on real remote connections.

## 2. Make Amarbot a conversational proxy for one Amarcode chat

Amarbot is the voice assistant the user talks to. It has its own conversation, scoped to one Amarcode chat. The coding agent handles work in that chat, and Amarbot follows its ACP events and can act on them. The Amarcode chat is the anchor even if its ACP session changes.

- **From user to agent.** Amarbot receives transcribed speech and interprets it using the conversation, earlier requests, and the known workspace state. When the intent is clear, it corrects likely transcription errors and writes a precise technical prompt for the agent, preserving the user's intent and constraints.
- **Clarification and authority.** If Amarbot cannot understand the request, cannot resolve what the user is referring to, or sees a consequential departure from the established scope, it asks a focused question before sending work. The farther a decision is from the prior request and current workspace state, the more it needs explicit direction from the user.
- **From agent to user.** Amarbot turns ACP progress, questions, and results into conversational replies. It relays the user's answers to the agent with the relevant context. If the user asks why the agent took an approach and the available events do not explain it, Amarbot asks the agent and relays its explanation.
- **Working memory.** Keep enough recent context to track references, clarifications, and what Amarbot already relayed. Saving a separate Amarbot transcript across reopenings is optional.
