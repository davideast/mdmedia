/**
 * "Auto model" for the prototype builder.
 *
 * The builder runs its model steps from the browser, so it asks the server to
 * pick a model once, at the start of a turn, and then uses that model for every
 * step. Pure TypeScript on Web APIs; the caller passes in how to reach the API.
 */

import { isChatModelName, type ChatModelName, type ChatRoutingRecord } from '../chat/types';

export const PROTOTYPE_ROUTE_MODEL_PATH = '/api/v1/chat/route-model';

/** The transport boundary: an authenticated `fetch` for Studio API paths. */
export type StudioApiFetch = (path: string, init: RequestInit) => Promise<Response>;

export interface ResolvePrototypeTurnModelParams {
  /** Whether "Auto model" is selected. When false the fallback model is used as is. */
  autoModel: boolean;
  /** The last model picked by hand; used when Auto model is off or routing is unreachable. */
  fallbackModel: ChatModelName;
  fetchApi: StudioApiFetch;
  text: string;
  referenceKinds?: readonly string[];
  slashCommand?: string | null;
  signal?: AbortSignal;
}

export interface PrototypeTurnModel {
  model: ChatModelName;
  /** How the model was chosen; null when it was not auto-routed. */
  routing: ChatRoutingRecord | null;
}

/** Chooses the model for one builder turn. Never throws. */
export async function resolvePrototypeTurnModel(
  params: ResolvePrototypeTurnModelParams,
): Promise<PrototypeTurnModel> {
  const fallback: PrototypeTurnModel = { model: params.fallbackModel, routing: null };
  if (!params.autoModel) return fallback;
  try {
    const response = await params.fetchApi(PROTOTYPE_ROUTE_MODEL_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        surface: 'prototype',
        text: params.text,
        referenceKinds: [...new Set(params.referenceKinds ?? [])],
        ...(params.slashCommand ? { slashCommand: params.slashCommand } : {}),
      }),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (!response.ok) return fallback;
    const body = (await response.json()) as { model?: unknown; routing?: ChatRoutingRecord };
    if (!isChatModelName(body.model)) return fallback;
    return { model: body.model, routing: body.routing ?? null };
  } catch {
    return fallback;
  }
}
