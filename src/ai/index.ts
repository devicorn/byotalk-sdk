// byotalk/ai — an AI user that answers chat and calls. Runs in your backend (docs/20-AI.md).
export { ByotalkAgent, createByotalkAgent } from "./agent.js";
export type { AgentEvents, AgentOptions, CallOptions as AgentCallOptions, EndedCall } from "./agent.js";
export type { CallLine, EditTranscript } from "./call-log.js";
export { langgraph, type LangGraphOptions } from "./brain.js";
export type { ChatAnswer, ChatOptions as AgentChatOptions } from "./chat.js";
export type { ContextSource } from "./mind.js";
export { byotalkSTT, type ByotalkSTTOptions, speech, type SpeechOptions, transcription, type TranscriptionOptions } from "./speech.js";
export type { VoiceDetector } from "./turns.js";
export { AgentError } from "./types.js";
export type {
  AgentChannel, AgentMessage, AgentSettings, AgentTool, AgentUser, AudioSource, Brain, FrameworkModel, LLM, LLMFunction, LLMRequest,
  OpenAICompatible, SpeechToText, STT, STTBackup, STTFunction, STTRequest, TextToSpeech, ToolContext, TTS, TTSFunction, TTSRequest, TurnInfo, Voice,
} from "./types.js";
export type { Filler, FillerOptions, SilenceOptions, TranscriptEntry, TurnTiming } from "./voice.js";
