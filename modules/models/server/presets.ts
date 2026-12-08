import type { Family } from "./providers/index.ts";

/*
 * The kinds of connection an administrator starts from (docs/design/models.md, section 1). A preset fills in the
 * address and says which protocol the connection speaks; the services with an OpenAI-compatible API share one
 * protocol. A1 brings these; the others the design names follow as presets of the same kind (A4 for the company's
 * own model servers).
 */

export interface PresetModelOption {
  /** Exact model ID sent to the provider API. */
  id: string;
  /** Short human-readable note (speed, accuracy, or typical use) shown beside the ID. */
  note: string;
  /** Pre-selected automatically when this preset is chosen. */
  recommended?: true;
}

export interface Preset {
  id: string;
  name: string;
  family: Family;
  private?: true;
  /** Where it is reached; none for a server whose address the administrator gives. */
  address?: string;
  /** Whether a connection needs a key: a model server of one's own may need none. */
  key: "required" | "optional";
  description: string;
  /** Curated built-in speech-to-text (transcription) models for presets that expose `/audio/transcriptions`. */
  speechModels?: readonly PresetModelOption[];
  /** Curated built-in text-to-speech (reading aloud) models for presets that support speech synthesis. */
  ttsModels?: readonly PresetModelOption[];
}

export const presets: Preset[] = [
  {
    id: "openai", name: "OpenAI", family: "openai", address: "https://api.openai.com/v1", key: "required",
    description: "GPT models, embeddings and speech, from OpenAI.",
    speechModels: [
      { id: "gpt-4o-mini-transcribe", note: "Fast, accurate, low-cost", recommended: true },
      { id: "gpt-4o-transcribe", note: "Highest accuracy" },
      { id: "whisper-1", note: "Classic Whisper with timestamps" },
    ],
    ttsModels: [
      { id: "gpt-4o-mini-tts", note: "Natural steerable speech, low cost", recommended: true },
      { id: "tts-1", note: "Low-latency speech synthesis" },
      { id: "tts-1-hd", note: "High-definition narration" },
    ],
  },
  { id: "anthropic", name: "Anthropic", family: "anthropic", address: "https://api.anthropic.com/v1", key: "required", description: "Claude models, from Anthropic." },
  {
    id: "google", name: "Google Gemini", family: "google", address: "https://generativelanguage.googleapis.com/v1beta", key: "required",
    description: "Gemini models, embeddings and speech synthesis, from the Gemini API.",
    ttsModels: [
      { id: "gemini-3.8-flash-tts", note: "Studio-grade multilingual speech", recommended: true },
      { id: "gemini-3.8-flash-lite-tts", note: "Low-latency, cost-efficient speech" },
      { id: "gemini-3.1-flash-tts-preview", note: "Gemini 3.1 Flash TTS preview" },
    ],
  },
  { id: "deepl", name: "DeepL", family: "deepl", address: "https://api.deepl.com/v2", key: "required", description: "Machine translation through the DeepL API. A Free account uses https://api-free.deepl.com/v2." },
  {
    id: "openrouter", name: "OpenRouter", family: "openai-compatible", address: "https://openrouter.ai/api/v1", key: "required",
    description: "A relay to many providers' models, with one key.",
    speechModels: [
      { id: "openai/gpt-4o-mini-transcribe", note: "Fast, accurate, low-cost", recommended: true },
      { id: "openai/gpt-4o-transcribe", note: "Highest accuracy" },
      { id: "openai/whisper-large-v3-turbo", note: "Fast open-weight Whisper" },
      { id: "openai/whisper-large-v3", note: "High-accuracy open-weight Whisper" },
      { id: "openai/whisper-1", note: "Classic Whisper" },
      { id: "qwen/qwen-audio-3.1-asr-flash", note: "Chinese & multilingual ASR" },
      { id: "deepgram/nova-3", note: "Low-latency multilingual ASR" },
    ],
    ttsModels: [
      { id: "google/gemini-3.8-flash-tts", note: "Gemini 3.8 Flash TTS, multilingual", recommended: true },
      { id: "google/gemini-3.8-flash-lite-tts", note: "Gemini 3.8 Flash-Lite TTS, low latency" },
      { id: "openai/gpt-4o-mini-tts", note: "OpenAI GPT-4o Mini TTS" },
      { id: "google/gemini-3.1-flash-tts-preview", note: "Gemini 3.1 Flash TTS preview" },
      { id: "microsoft/mai-voice-2.1-flash", note: "Microsoft MAI-Voice 2.1 Flash" },
      { id: "elevenlabs/eleven-v4-turbo", note: "ElevenLabs v4 Turbo, expressive" },
      { id: "fish-audio/s3-pro", note: "Fish Audio S3 Pro, Chinese & English" },
    ],
  },
  { id: "deepseek", name: "DeepSeek", family: "openai-compatible", address: "https://api.deepseek.com/v1", key: "required", description: "DeepSeek's chat and reasoning models." },
  {
    id: "qwen", name: "Alibaba Qwen (Bailian)", family: "openai-compatible", address: "https://dashscope.aliyuncs.com/compatible-mode/v1", key: "required",
    description: "Qwen models, through Alibaba Cloud Model Studio's compatible API.",
    speechModels: [
      { id: "qwen3-asr-flash", note: "Fast Chinese & multilingual ASR", recommended: true },
      { id: "qwen-audio-3.1-asr-flash", note: "Qwen Audio 3.1 ASR" },
      { id: "paraformer-realtime-v2", note: "Real-time Chinese & English ASR" },
      { id: "paraformer-v2", note: "Multilingual batch ASR" },
      { id: "sensevoice-v1", note: "Multilingual ASR" },
    ],
  },
  {
    id: "openai-compatible", name: "OpenAI-compatible server", family: "openai-compatible", key: "optional",
    description: "Any service or model server of your own with an OpenAI-compatible API: vLLM, SGLang, Ollama, Xinference and others.",
    speechModels: [
      { id: "whisper-large-v3-turbo", note: "Fast multilingual Whisper (Groq / vLLM / SiliconFlow)" },
      { id: "whisper-large-v3", note: "High-accuracy multilingual Whisper" },
      { id: "whisper-1", note: "Standard OpenAI-compatible Whisper" },
      { id: "FunAudioLLM/SenseVoiceSmall", note: "Fast Chinese & English ASR (SiliconFlow / FunASR)" },
    ],
    ttsModels: [
      { id: "gpt-4o-mini-tts", note: "OpenAI-compatible steerable TTS" },
      { id: "tts-1", note: "Standard OpenAI-compatible TTS" },
      { id: "tts-1-hd", note: "High-definition OpenAI-compatible TTS" },
      { id: "kokoro", note: "Open-weight Kokoro TTS (Speaches / Kokoro-FastAPI)" },
    ],
  },
  {
    id: "self-hosted", name: "Self-hosted model server", family: "openai-compatible", key: "optional", private: true,
    description: "A model server operated by your organization (vLLM, SGLang, Ollama, Xinference, or Open Workspace's local services/llm). Private-only policies may send it data.",
    speechModels: [
      { id: "whisper-large-v3-turbo", note: "Fast multilingual Whisper" },
      { id: "whisper-large-v3", note: "High-accuracy multilingual Whisper" },
      { id: "faster-whisper-large-v3", note: "Faster-Whisper / Speaches" },
      { id: "whisper-1", note: "Generic local Whisper alias" },
    ],
    ttsModels: [
      { id: "kokoro", note: "Open-weight Kokoro TTS" },
      { id: "tts-1", note: "OpenAI-compatible local TTS alias" },
      { id: "tts-1-hd", note: "High-definition local TTS alias" },
      { id: "gpt-4o-mini-tts", note: "OpenAI-compatible local TTS" },
    ],
  },
];

export const presetOf = (id: string) => presets.find((preset) => preset.id === id);
