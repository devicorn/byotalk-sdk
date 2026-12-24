# Example: a shop with an AI agent

Pedal Shop, a bicycle workshop. Customers see their repairs and can chat with or call "Mia", an AI agent.
Mia knows the customer who is asking and can book a repair, which then appears on the page.

- `agent.mjs`: the AI agent (`createByotalkAgent` from `byotalk/ai`): instructions, context for each customer, one tool.
- `server.mjs`: **your backend**. Runs the agent, signs people in, creates ByoTalk user tokens. The ByoTalk
  secret key and the AI provider keys stay here.
- `shop.mjs`: the shop's data, in memory. Bookings are gone after a restart.
- `public/`: **your web app**. A normal ByoTalk chat and call: nothing in it is specific to AI.

## Run it

You need Node 22 or newer, a ByoTalk server that includes AI agents (`byotalk-server`: `pnpm dev`) and the
dashboard (`byotalk-web`: `pnpm dev`).

1. In the dashboard create a project, open its Development environment, and copy the secret key
   (**API keys**, Reveal) and the environment id (**Quick start**).
2. Build the SDK and configure the example:

   ```bash
   cd byotalk-sdk
   pnpm install && pnpm build
   cp examples/ai-support/.env.example examples/ai-support/.env   # fill it in
   node --env-file=examples/ai-support/.env examples/ai-support/server.mjs
   ```

3. Open http://localhost:5174.

`LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` work with every provider that offers the OpenAI API format. To use a
LangChain, LangGraph or Vercel AI SDK model instead, pass it as `llm` in `agent.mjs`.

Calls need speech-to-text and text-to-speech: set `STT_*`, `TTS_*` and `TTS_VOICE`. Without them the Call button is
hidden and the chat works as before.

## Try

- "Is my bike ready?" as Ravi, then switch to Maya and ask again: each customer gets their own answer.
- "Please book a repair for my red mountain bike on Tuesday, the chain is broken."
- Call Mia, interrupt her while she speaks, hang up: the transcript appears in the chat.
- Dashboard, your environment, **AI agents**, Mia: change the greeting, add a rule or pause her. No restart needed.

The sign-in accepts anyone. It is for a demo on your own computer: the server listens on localhost only and refuses
production keys.
