import type { JSX } from "react";
import {
  formatAutoModelLabel,
  formatChatRoutingDetail,
  formatChatRoutingLabel,
  type StoredChatMessage,
} from "@/lib/chat/types";

const NOTE_CLASS = "t-mono text-[11px] leading-none text-ink-faint";

/**
 * A quiet line under an auto-routed reply naming the model that answered.
 * Replies from a hand-picked model render nothing.
 */
export function ChatRoutingNote({
  message,
}: {
  message: Pick<StoredChatMessage, "model" | "routing">;
}): JSX.Element | null {
  const label = formatChatRoutingLabel(message);
  if (!label || !message.routing) return null;
  return (
    <p
      data-chat-routing-note
      title={formatChatRoutingDetail(message.routing)}
      className={NOTE_CLASS}
    >
      {label}
    </p>
  );
}

/**
 * The same quiet line for surfaces that only know that Auto model chose, and
 * which model ran. Renders nothing unless Auto model chose.
 */
export function AutoModelNote({
  autoModel,
  model,
}: {
  autoModel: boolean | null | undefined;
  model: string | null | undefined;
}): JSX.Element | null {
  if (!autoModel || !model) return null;
  return (
    <p data-chat-routing-note title="Auto model picked this model for the message." className={NOTE_CLASS}>
      {formatAutoModelLabel(model)}
    </p>
  );
}
