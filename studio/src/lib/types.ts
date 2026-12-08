/**
 * Shared domain types.
 *
 * This file is the contract between the server (route handlers, admin SDK) and
 * the client (reader, player, studio). Both sides import from here; neither
 * side redefines these shapes locally.
 */

/** The 30 Gemini TTS voices mdmedia accepts. */
export const VOICES = [
  "Zephyr",
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Leda",
  "Orus",
  "Aoede",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
] as const;

export type VoiceName = (typeof VOICES)[number] | (string & {});

export type VoiceProvider = "gemini" | "elevenlabs";

export const VOICE_PROVIDER_LABEL: Record<VoiceProvider, string> = {
  gemini: "Gemini",
  elevenlabs: "ElevenLabs",
};

export function isElevenLabsVoiceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{20}$/.test(value);
}

/** The UI keeps the display name separate from the provider's stable identifier. */
export interface VoiceChoice {
  provider: VoiceProvider;
  id: string;
  name: string;
}

/** A stable preference key. Names and permission to use a voice live elsewhere. */
export type VoiceRef = Pick<VoiceChoice, "provider" | "id">;

export function isVoiceRef(value: unknown): value is VoiceRef {
  if (!value || typeof value !== "object") return false;
  const ref = value as Partial<VoiceRef>;
  return (ref.provider === "gemini" && (VOICES as readonly string[]).includes(ref.id ?? ""))
    || (ref.provider === "elevenlabs" && isElevenLabsVoiceId(ref.id));
}

export const DEFAULT_VOICE: VoiceName = "Kore";

/** Supported Gemini TTS models for audio generation. */
export const TTS_MODELS = [
  "gemini-3.8-flash-tts",
  "gemini-3.8-flash-lite-tts",
] as const;

export type TTSModelName = (typeof TTS_MODELS)[number];

export const DEFAULT_TTS_MODEL: TTSModelName = "gemini-3.8-flash-tts";

export {
  AUTO_CHAT_MODEL,
  AUTO_CHAT_MODEL_OPTION,
  CHAT_MODELS,
  CHAT_MODEL_OPTIONS,
  CHAT_MODEL_SELECTIONS,
  chatModelSelectionSettings,
  DEFAULT_CHAT_MODEL,
  CHAT_EFFORT_LEVELS,
  CHAT_EFFORT_OPTIONS,
  DEFAULT_CHAT_EFFORT,
  isChatModelName,
  isChatModelSelection,
  isChatEffortLevel,
  type ChatModelName,
  type ChatModelSelection,
  type ChatEffortLevel,
} from "./chat/types";
import {
  DEFAULT_CHAT_EFFORT,
  DEFAULT_CHAT_MODEL,
  type ChatEffortLevel,
  type ChatModelName,
  type ChatModelSelection,
} from "./chat/types";

/** Who can read a narration. */
export type Visibility = "private" | "shared" | "public";

/** Upper bound on `sharedWith`, enforced in Rules and on the server. */
export const MAX_SHARED_WITH = 50;

/**
 * A single word, aligned against the audio timeline.
 *
 * `charStart` / `charEnd` index into the **transcript** (the text that was
 * actually spoken), not the user's original markdown. The server resolves the
 * offset before streaming so the client never needs mdmedia's Node-only
 * aligner.
 */
export interface AlignedWord {
  /** Absolute ms from the start of the track. */
  startMs: number;
  endMs: number;
  /** Absolute character offsets into the transcript. */
  charStart: number;
  charEnd: number;
}

/** One synthesized chunk and where it sits in the track and the transcript. */
export interface AlignedChunk {
  index: number;
  startMs: number;
  endMs: number;
  /** Absolute character offset of this chunk's text within the transcript. */
  docOffset: number;
  text: string;
  words: AlignedWord[];
}

export type NarrationErrorCategory =
  | "policy"
  | "quota"
  | "config"
  | "invalid_input"
  | "transient"
  | "system";

/** The Firestore document at `narrations/{id}`. */
export interface Narration {
  id: string;
  ownerUid: string;
  /** A locked narration is kept until unlocked. Written server-side only. */
  locked?: boolean;
  /** When this narration expires, if set on it directly. */
  expiresAt?: number | null;
  /** When retention deleted the recording. The text is kept; `null` or absent while the audio exists. Written server-side only. */
  audioExpiredAt?: number | null;
  title: string;
  /** What the user pasted in. */
  sourceMarkdown: string;
  /** What was actually spoken. The reader renders this. */
  transcript: string;
  voice: VoiceName;
  voiceProvider?: VoiceProvider;
  voiceId?: string;
  model?: TTSModelName;
  promptStyle: string;
  speed?: number;
  verbalizeDiagrams?: boolean;
  /** Whether the source was rewritten for the ear before synthesis. */
  adapted: boolean;
  status: NarrationStatus;
  durationMs: number;
  /** Storage object name. Shares the document id. */
  audioPath: string;
  /** Storage object name for the word timings. Shares the document id. */
  timingsPath: string;
  visibility: Visibility;
  sharedWith: string[];
  /** Optional display map (uid -> email) for recipients in `sharedWith`. */
  sharedWithLabels?: Record<string, string>;
  /** Denormalized so a shared narration can be attributed without exposing
   *  the owner's profile, which is owner-only by design. */
  authorName: string;
  authorPhoto: string;
  createdAt: number;
  updatedAt: number;
  /** Present only when `status === "error"`. */
  errorMessage?: string;
  errorCode?: string;
  errorCategory?: NarrationErrorCategory;
  errorChunkIndex?: number;
  errorActionableHint?: string;
  /** What this narration was made from, when Studio started it from other work. Written server-side only. */
  source?: NarrationSource;
}

/** A narration started from a video analysis result. */
export type NarrationSource = { kind: 'analysis'; analysisId: string; generationId: string };

export type NarrationStatus = "streaming" | "ready" | "error";

/** Upper bound on `narrationIds` per playlist, enforced in Rules. */
export const MAX_PLAYLIST_ITEMS = 100;

/** The Firestore document at `playlists/{id}`. Owner-only. */
export interface Playlist {
  id: string;
  ownerUid: string;
  title: string;
  description: string;
  /** Ordered narration document IDs belonging to this playlist. */
  narrationIds: string[];
  createdAt: number;
  updatedAt: number;
}

/** The Firestore document at `users/{uid}`. Owner-only. */
export interface UserProfile {
  uid: string;
  displayName: string;
  photoURL: string;
  email: string;
  bio: string;
  createdAt: number;
  updatedAt: number;
  settings: UserSettings;
}

/** Predefined inline word highlight presets with WCAG AAA accessible background and text contrast. */
export const HIGHLIGHT_COLORS = [
  {
    id: "amber",
    label: "Amber Gold",
    bg: "#fde68a",
    text: "#1c1917",
  },
  {
    id: "sky",
    label: "Sky Blue",
    bg: "#bae6fd",
    text: "#0c1929",
  },
  {
    id: "emerald",
    label: "Mint Emerald",
    bg: "#a7f3d0",
    text: "#062419",
  },
  {
    id: "violet",
    label: "Soft Violet",
    bg: "#ddd6fe",
    text: "#1e1035",
  },
  {
    id: "rose",
    label: "Coral Rose",
    bg: "#fecdd3",
    text: "#2c0b14",
  },
  {
    id: "lime",
    label: "Highlighter Lime",
    bg: "#d9f99d",
    text: "#1a2e05",
  },
] as const;

export type HighlightColorId = (typeof HIGHLIGHT_COLORS)[number]["id"];

export const DEFAULT_HIGHLIGHT_COLOR: HighlightColorId = "amber";

/**
 * Default prompt extension for generating structured Markdown headings during audio adaptation.
 * Used as the default text in the composer's custom instructions textarea.
 */
export const DEFAULT_HEADING_INSTRUCTIONS = `Document Headings & Section Structure:
- Organize the narrated script using clear, concise Markdown headings (# for the main document title, and ## or ### for major thematic sections and transitions).
- If the source document lacks headings or only has raw prose/notes, synthesize descriptive # and ## section headings at natural topic boundaries so the reader view is well-structured and scannable.
- Place each heading on its own line separated by blank lines (\\n\\n), without trailing periods on the heading line.`;

/** A named, reusable block of text: a delivery style or rewrite instructions. */
export interface TextPreset {
  id: string;
  name: string;
  text: string;
}

export const MAX_SAVED_PRESETS = 20;
export const MAX_PRESET_NAME = 60;
export const MAX_PRESET_TEXT = 4000;

/** Delivery styles every reader starts with. Saved presets are listed after these. */
export const DELIVERY_PRESETS: readonly TextPreset[] = [
  { id: "builtin:warm", name: "Warm and unhurried", text: "Warm, unhurried narration." },
  { id: "builtin:conversational", name: "Conversational", text: "Friendly and conversational, like explaining an idea to a curious colleague." },
  { id: "builtin:crisp", name: "Crisp and clear", text: "Crisp, clear, and confident, at a measured pace." },
  { id: "builtin:documentary", name: "Documentary", text: "Calm, rich documentary narration with thoughtful pauses between ideas." },
];

/** Rewrite instructions every reader starts with. */
export const INSTRUCTION_PRESETS: readonly TextPreset[] = [
  { id: "builtin:headings", name: "Headings and sections", text: DEFAULT_HEADING_INSTRUCTIONS },
];

export interface UserSettings {
  /** How long generations are kept: a default per media type and a global one. */
  retention?: import('./retention').RetentionSettings;
  imageDefaults?: import('./media-types').ImageRequest;
  musicDefaults?: import('./media-types').MusicRequest;
  videoDefaults?: import('./media-types').VideoRequest;
  defaultVoice: VoiceName;
  /** New preference shape; legacy provider/id fields remain readable during migration. */
  defaultVoiceRef?: VoiceRef;
  defaultVoiceProvider?: VoiceProvider;
  defaultVoiceId?: string;
  pinnedVoiceRefs?: VoiceRef[];
  /** Gemini TTS model used for new narrations with a Gemini reader. */
  defaultGeminiModel: TTSModelName;
  /**
   * The last real model picked for chat. Prototypes read this as their default,
   * so it is always a model name and never `auto`.
   */
  chatModel: ChatModelName;
  /**
   * What Studio Chat's model picker is set to: a model, or `auto` to route each
   * message. Only Studio Chat reads this.
   */
  chatModelSelection: ChatModelSelection;
  /** Default reasoning effort (`thinking_level`) for Studio Contextual Chat. */
  chatEffort: ChatEffortLevel;
  defaultPromptStyle: string;
  /** Rewrite markdown for the ear before synthesis. */
  rewriteForNarration: boolean;
  /** Start playing as soon as the first chunk lands. */
  autoPlay: boolean;
  /** Default visibility for newly created narrations. */
  defaultVisibility: Visibility;
  /** Predefined accessible inline highlight color preset. */
  highlightColor: HighlightColorId;
  /** Delivery styles saved by this person, listed after {@link DELIVERY_PRESETS}. */
  deliveryPresets: TextPreset[];
  /** Rewrite instructions saved by this person, listed after {@link INSTRUCTION_PRESETS}. */
  instructionPresets: TextPreset[];
  /** Rewrite instructions new narrations start with. */
  defaultRewriteInstructions: string;
  /** Format headings, fences, tables, and Mermaid charts during adaptation. */
  structureMarkdown: boolean;
  /** Describe Mermaid and ASCII diagrams aloud instead of skipping them. */
  verbalizeDiagrams: boolean;
}

export const DEFAULT_SETTINGS: UserSettings = {
  defaultVoice: DEFAULT_VOICE,
  defaultVoiceRef: { provider: "gemini", id: DEFAULT_VOICE },
  pinnedVoiceRefs: [],
  defaultGeminiModel: DEFAULT_TTS_MODEL,
  chatModel: DEFAULT_CHAT_MODEL,
  chatModelSelection: DEFAULT_CHAT_MODEL,
  chatEffort: DEFAULT_CHAT_EFFORT,
  defaultPromptStyle: "Warm, unhurried narration.",
  rewriteForNarration: true,
  autoPlay: true,
  defaultVisibility: "private",
  highlightColor: DEFAULT_HIGHLIGHT_COLOR,
  deliveryPresets: [],
  instructionPresets: [],
  defaultRewriteInstructions: DEFAULT_HEADING_INSTRUCTIONS,
  structureMarkdown: false,
  verbalizeDiagrams: false,
};

/** Read current and legacy settings through one migration path. */
export function readDefaultVoiceRef(value: unknown): VoiceRef {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (isVoiceRef(raw.defaultVoiceRef)) return raw.defaultVoiceRef;
  const legacy = { provider: raw.defaultVoiceProvider, id: raw.defaultVoiceId };
  if (isVoiceRef(legacy)) return legacy;
  const gemini = { provider: "gemini", id: raw.defaultVoice };
  return isVoiceRef(gemini) ? gemini : { provider: "gemini", id: DEFAULT_VOICE };
}

export function settingsDefaultVoice(settings: UserSettings): VoiceChoice {
  const ref = readDefaultVoiceRef(settings);
  return { ...ref, name: ref.provider === "gemini" ? ref.id : settings.defaultVoice };
}

/* ==========================================================================
   The NDJSON stream contract for POST /api/narrations
   ========================================================================== */

/**
 * Events the generation route streams back, one JSON object per line.
 *
 * Ordering guarantee: exactly one `meta` first, then any number of
 * `transcript` / `audio` / `chunk` events, then exactly one terminal
 * `done` or `error`.
 */
export type StreamEvent =
  | StreamMetaEvent
  | StreamTranscriptEvent
  | StreamAudioEvent
  | StreamChunkEvent
  | StreamDoneEvent
  | StreamErrorEvent;

export interface StreamMetaEvent {
  type: "meta";
  /** The Firestore document id, generated before synthesis starts. The
   *  Storage object shares it. */
  id: string;
  title: string;
  voice: VoiceName;
  voiceProvider?: VoiceProvider;
  model?: TTSModelName;
  totalChunks: number;
  totalChars: number;
  speed?: number;
  verbalizeDiagrams?: boolean;
}

/** The full spoken script, sent once, before any audio. The reader renders
 *  this immediately so text leads the audio rather than trailing it. */
export interface StreamTranscriptEvent {
  type: "transcript";
  transcript: string;
  /** Character offset of each chunk within the transcript. */
  chunkOffsets: number[];
}

/** A slice of raw 24kHz/16-bit/mono PCM, base64 encoded. No WAV header. */
export interface StreamAudioEvent {
  type: "audio";
  chunkIndex: number;
  pcm: string;
}

/** A chunk finished synthesizing; its alignment is now exact. */
export interface StreamChunkEvent {
  type: "chunk";
  chunk: AlignedChunk;
}

export interface StreamDoneEvent {
  type: "done";
  id: string;
  durationMs: number;
}

export interface StreamErrorEvent {
  type: "error";
  message: string;
  code?: string;
  category?: "policy" | "quota" | "config" | "invalid_input" | "transient" | "system";
  chunkIndex?: number;
  actionableHint?: string;
  retryable?: boolean;
}

/* ==========================================================================
   Audio format constants — 24 kHz, 16-bit, mono.
   ========================================================================== */

export const SAMPLE_RATE = 24_000;
export const BYTES_PER_MS = 48;
export const WAV_HEADER_BYTES = 44;
