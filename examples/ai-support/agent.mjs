// The AI agent: a ByoTalk user that this backend runs. Provider keys stay here.
import { createByotalkAgent } from "../../dist/ai.js";
import { bookRepair, customer } from "./shop.mjs";

export const AGENT_ID = "mia";

/** An OpenAI-compatible endpoint from `<prefix>_BASE_URL`, `_MODEL`, `_API_KEY`, `_BODY`. */
function endpoint(env, prefix) {
  const baseUrl = env[`${prefix}_BASE_URL`];
  const model = env[`${prefix}_MODEL`];
  if (!baseUrl || !model) return undefined;
  const body = env[`${prefix}_BODY`];
  return { baseUrl, model, apiKey: env[`${prefix}_API_KEY`] || undefined, ...(body ? { body: JSON.parse(body) } : {}) };
}

export function createShopAgent({ server, realtimeUrl, env, onBooking }) {
  const llm = endpoint(env, "LLM");
  if (!llm) throw new Error("Set LLM_BASE_URL and LLM_MODEL (see .env.example)");
  const stt = endpoint(env, "STT");
  const tts = endpoint(env, "TTS");
  if (!stt !== !tts) throw new Error("Calls need both STT_* and TTS_* (see .env.example)");
  const voice = env.TTS_VOICE;

  const agent = createByotalkAgent({
    server,
    realtimeUrl,
    userId: AGENT_ID,
    name: "Mia",
    // Also accepted here: a LangChain model, a LangGraph graph, a Vercel AI SDK model or a function.
    llm,
    ...(stt ? { stt, tts } : {}),
    ...(voice ? { voices: [{ id: voice, name: voice }] } : {}),
    instructions: [
      "You are Mia, the AI assistant of Pedal Shop, a bicycle workshop.",
      "Opening hours: Monday to Saturday, nine to six. Closed on Sunday.",
      "You answer questions about repairs and book new ones.",
      "To book a repair you need the bike, the problem and the day. Ask for what is missing, then call book_repair.",
      "Never say that a repair is booked unless book_repair returned a repair number. Always tell the customer that number.",
    ].join("\n"),
    // Runs before every reply, so the agent always knows the current state.
    context: ({ user }) => {
      const c = customer(user.id);
      if (!c) return "This person is not a customer yet.";
      return `Customer: ${c.name}\nTheir repairs and bookings right now, including any made a moment ago:\n${c.repairs.map((r) => `- ${r.id}: ${r.bike}, ${r.work}. Status: ${r.status}. Price: ${r.price}.`).join("\n")}`;
    },
    tools: [
      {
        name: "book_repair",
        description: "Books a repair for this customer and returns the repair number.",
        parameters: {
          type: "object",
          properties: {
            bike: { type: "string", description: "Which bike, e.g. 'red mountain bike'" },
            problem: { type: "string", description: "What should be repaired" },
            day: { type: "string", description: "The day the customer asked for, e.g. 'Tuesday'" },
          },
          required: ["bike", "problem", "day"],
        },
        // The customer comes from `user`, never from the model's arguments.
        execute: (args, { user }) => {
          if (!customer(user.id)) throw new Error("Not a customer");
          const repair = bookRepair(user.id, args);
          onBooking?.(user.id, repair);
          return repair;
        },
      },
    ],
    // Used where the dashboard field is empty: dashboard → your environment → AI agents.
    settings: { greeting: "Hello, this is Mia, the AI assistant of Pedal Shop. How can I help?", replyLength: "short", ...(voice ? { voice } : {}) },
  });
  agent.on("error", (e) => console.error(`agent: ${e.code}: ${e.message}`));
  return { agent, calls: !!stt };
}
