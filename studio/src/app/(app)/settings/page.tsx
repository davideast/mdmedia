"use client";

import { LogOut, Settings as SettingsIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useNarration } from "@/components/shell/narration-provider";
import { WorkbenchPanel } from "@/components/shell/workbench-panel";
import { ConnectedApps } from "@/components/studio/connected-apps";
import { PresetList } from "@/components/studio/preset-list";
import { RetentionSettings } from "@/components/studio/retention-settings";
import { VoicePicker } from "@/components/studio/voice-picker";
import { useAuth } from "@/lib/auth-context";
import {
  CHAT_EFFORT_OPTIONS,
  AUTO_CHAT_MODEL,
  AUTO_CHAT_MODEL_OPTION,
  CHAT_MODEL_SELECTIONS,
  chatModelSelectionSettings,
  DEFAULT_SETTINGS,
  DELIVERY_PRESETS,
  INSTRUCTION_PRESETS,
  HIGHLIGHT_COLORS,
  settingsDefaultVoice,
  TTS_MODELS,
  type ChatEffortLevel,
  type ChatModelSelection,
  type HighlightColorId,
  type TTSModelName,
  type UserSettings,
  type Visibility,
} from "@/lib/types";

const VISIBILITY: ReadonlyArray<{ value: Visibility; label: string }> = [
  { value: "private", label: "Only me" },
  { value: "shared", label: "People I choose" },
  { value: "public", label: "Anyone with the link" },
];

const THEMES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

function Row({
  label,
  hint,
  htmlFor,
  stacked = false,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor: string;
  stacked?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={
        stacked
          ? "grid min-w-0 grid-cols-1 gap-3"
          : "grid min-w-0 grid-cols-1 items-center gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)] md:gap-6"
      }
    >
      <div className="grid min-w-0 gap-1">
        <Label htmlFor={htmlFor} className="t-card-title font-normal">
          {label}
        </Label>
        {hint === undefined ? null : <p className="t-meta">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

export default function SettingsPage() {
  const { profile, defaultReader, updateSettings, signOutUser } = useAuth();
  const { highlightColor, setHighlightColor } = useNarration();
  const { theme, setTheme } = useTheme();

  const settings: UserSettings = profile?.settings ?? DEFAULT_SETTINGS;

  const save = (patch: Partial<UserSettings>) => {
    try {
      void updateSettings(patch, {
        onError: () => toast.error("That setting did not save. Try again."),
      });
    } catch {
      toast.error("That setting did not save. Try again.");
    }
  };

  return (
    <WorkbenchPanel
      workspacePage
      title="Settings"
      icon={<SettingsIcon size={13} strokeWidth={2} />}
      viewGrid
      gridVariant="wide"
    >
      <p className="t-lead">These apply to every new narration you start.</p>

        <div className="grid min-w-0 gap-6">
          <Row label="Appearance" htmlFor="appearance-theme">
            <Select value={theme ?? "system"} onValueChange={setTheme}>
              <SelectTrigger id="appearance-theme" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {THEMES.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>

          <Separator />

          <Row
            label="Highlight color"
            hint="Accessible inline highlight background and text color while listening."
            htmlFor="highlight-color"
          >
            <div id="highlight-color" className="grid min-w-0 grid-cols-3 gap-2">
              {HIGHLIGHT_COLORS.map((preset) => {
                const selected = highlightColor === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setHighlightColor(preset.id as HighlightColorId)}
                    className={`flex min-w-0 items-center gap-1.5 rounded-md border px-2 py-1.5 text-left text-[0.78rem] transition-all ${
                      selected
                        ? "border-foreground ring-1 ring-foreground"
                        : "border-border hover:border-border-strong"
                    }`}
                  >
                    <span
                      style={{ backgroundColor: preset.bg, color: preset.text }}
                      className="inline-flex h-5 w-6 flex-none items-center justify-center rounded-[3px] font-mono text-[11px] font-semibold"
                    >
                      Aa
                    </span>
                    <span className="min-w-0 truncate">{preset.label.split(" ")[0]}</span>
                  </button>
                );
              })}
            </div>
          </Row>

          <Separator />

          <Row label="Reader" htmlFor="default-voice"
            hint={settingsDefaultVoice(settings).provider === "elevenlabs" && defaultReader.provider === "gemini"
              ? "Kore is used until your saved ElevenLabs reader is available."
              : undefined}>
            <VoicePicker
              id="default-voice"
              value={defaultReader}
              onChange={(voice) => save({
                defaultVoice: voice.name,
                defaultVoiceRef: { provider: voice.provider, id: voice.id },
                defaultVoiceProvider: voice.provider,
                defaultVoiceId: voice.id,
              })}
            />
          </Row>

          <Separator />

          <Row
            label="Gemini model"
            hint="Used when you choose a Gemini reader."
            htmlFor="default-gemini-model"
          >
            <Select
              value={settings.defaultGeminiModel}
              onValueChange={(value) => save({ defaultGeminiModel: value as TTSModelName })}
            >
              <SelectTrigger id="default-gemini-model" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TTS_MODELS.map((model) => (
                  <SelectItem key={model} value={model}>
                    {model}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>

          {defaultReader.provider !== "elevenlabs" ? (
            <>
              <Separator />
              <Row
                stacked
                label="Delivery"
                hint="Choose the default delivery and manage saved delivery presets. Narrations keep their own text if a preset is edited or deleted."
                htmlFor="default-style"
              >
                <PresetList
                  id="default-style"
                  label="Delivery"
                  builtInPresets={DELIVERY_PRESETS}
                  savedPresets={settings.deliveryPresets}
                  defaultText={settings.defaultPromptStyle}
                  placeholder="Describe tone, pacing, and character…"
                  onSave={({ presets, defaultText }) =>
                    save({
                      deliveryPresets: presets,
                      defaultPromptStyle: defaultText,
                    })
                  }
                />
              </Row>
            </>
          ) : null}

          <Separator />

          <Row
            label="Rewrite for the ear"
            hint="Turn written structure into something that sounds natural read aloud."
            htmlFor="default-rewrite"
          >
            <div className="justify-self-end">
              <Switch
                id="default-rewrite"
                checked={settings.rewriteForNarration}
                onCheckedChange={(checked) => save({ rewriteForNarration: checked })}
              />
            </div>
          </Row>

          <Separator />

          <Row
            stacked
            label="Custom instructions"
            hint="Choose the default rewrite instructions and manage saved instruction presets."
            htmlFor="default-instructions"
          >
            <PresetList
              id="default-instructions"
              label="Instruction"
              builtInPresets={INSTRUCTION_PRESETS}
              savedPresets={settings.instructionPresets}
              defaultText={settings.defaultRewriteInstructions}
              placeholder="Tell the rewrite how to handle headings, code, or tone…"
              onSave={({ presets, defaultText }) =>
                save({
                  instructionPresets: presets,
                  defaultRewriteInstructions: defaultText,
                })
              }
            />
          </Row>

          <Separator />

          <Row
            label="Clean document structure"
            hint="Format headings, fences, tables, and Mermaid charts."
            htmlFor="default-structure"
          >
            <div className="justify-self-end">
              <Switch
                id="default-structure"
                checked={settings.structureMarkdown}
                onCheckedChange={(checked) => save({ structureMarkdown: checked })}
              />
            </div>
          </Row>

          <Separator />

          <Row
            label="Verbalize diagrams"
            hint="Translate Mermaid and ASCII diagrams into spoken descriptions."
            htmlFor="default-verbalize"
          >
            <div className="justify-self-end">
              <Switch
                id="default-verbalize"
                checked={settings.verbalizeDiagrams}
                onCheckedChange={(checked) => save({ verbalizeDiagrams: checked })}
              />
            </div>
          </Row>

          <Separator />

          <Row label="Start playing automatically" htmlFor="default-autoplay">
            <div className="justify-self-end">
              <Switch
                id="default-autoplay"
                checked={settings.autoPlay}
                onCheckedChange={(checked) => save({ autoPlay: checked })}
              />
            </div>
          </Row>

          <Separator />

          <Row label="Who can listen" hint="The default for anything new." htmlFor="default-visibility">
            <Select
              value={settings.defaultVisibility}
              onValueChange={(value) => save({ defaultVisibility: value as Visibility })}
            >
              <SelectTrigger id="default-visibility" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VISIBILITY.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
        </div>

        <Separator />

        <div className="grid gap-5">
          <div className="grid gap-1">
            <h2 className="t-card-title">Chat</h2>
            <p className="t-meta">Default Gemini model and reasoning effort for Studio Chat. You can also switch models inline from the chat composer.</p>
          </div>

          <Row
            label="Chat model"
            hint="Model used across chat turns and tool calls. Auto model picks one for each message."
            htmlFor="chat-model"
          >
            <Select
              value={settings.chatModelSelection}
              onValueChange={(value) =>
                save(chatModelSelectionSettings(value as ChatModelSelection))
              }
            >
              <SelectTrigger id="chat-model" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CHAT_MODEL_SELECTIONS.map((model) => (
                  <SelectItem key={model} value={model}>
                    {model === AUTO_CHAT_MODEL ? AUTO_CHAT_MODEL_OPTION.label : model}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>

          <Row
            label="Reasoning effort"
            hint="Controls how much thinking budget Gemini spends before answering or calling tools."
            htmlFor="chat-effort"
          >
            <Select
              value={settings.chatEffort}
              onValueChange={(value) => save({ chatEffort: value as ChatEffortLevel })}
            >
              <SelectTrigger id="chat-effort" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CHAT_EFFORT_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
        </div>

        <Separator />

        <div className="grid gap-5">
          <div className="grid gap-1">
            <h2 className="t-card-title">How long to keep things</h2>
            <p className="t-meta">Generations are deleted after this long unless you lock them or give them their own time. Locked items are never deleted.</p>
          </div>
          <RetentionSettings />
        </div>

        <Separator />

        <Row label="Connected apps" hint="Command-line tools and coding agents with approved access to your private media." htmlFor="connected-apps">
          <div id="connected-apps" className="min-w-0">
            <ConnectedApps />
          </div>
        </Row>

        <div>
          <Button
            type="button"
            variant="outline"
            onClick={() => void signOutUser()}
            className="gap-2 rounded-full"
          >
            <LogOut size={15} strokeWidth={2} />
            Sign out
          </Button>
        </div>
    </WorkbenchPanel>
  );
}
