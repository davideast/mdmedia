/**
 * Runs the labelled set through the live Auto router and reports how well the
 * routed tier agrees with the labels.
 *
 *   bun --env-file=.env scripts/eval-chat-router.ts [--json]
 *
 * Needs GEMINI_API_KEY. Uses the production request, policy and timeout, so a
 * slow or failed call counts as the fallback it would be in a real turn.
 */

import {
  ROUTING_POLICY,
  ROUTING_TIMEOUT_MS,
  createFetchDecisionsClient,
  routeChatModel,
} from '../src/lib/chat/model-router';
import { DEFAULT_CHAT_MODEL } from '../src/lib/chat/types';
import { ROUTER_EVAL_SET, type EvalTier, type RouterEvalCase } from './chat-router-eval-set';

const TIERS: readonly EvalTier[] = ['light', 'ordinary', 'complex'];
const rank = (tier: EvalTier): number => TIERS.indexOf(tier);

/** The tier a model stands for, so a fallback is scored by the model it used. */
function tierOfModel(model: string): EvalTier {
  const found = TIERS.find((tier) => ROUTING_POLICY.models[tier] === model);
  if (!found) throw new Error(`Model ${model} is not in the routing policy.`);
  return found;
}

/** The label after the tool floor: tools or a slash command never route below it. */
function expectedTier(item: RouterEvalCase): EvalTier {
  const floored = item.tools || item.slashCommand;
  return floored && rank(item.reasoning) < rank(ROUTING_POLICY.toolFloor)
    ? ROUTING_POLICY.toolFloor
    : item.reasoning;
}

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('Set GEMINI_API_KEY to run the live router evaluation.');
  process.exit(1);
}
const client = createFetchDecisionsClient({ apiKey });

interface EvalRow {
  text: string;
  label: EvalTier;
  labelTools: boolean;
  expected: EvalTier;
  got: EvalTier;
  model: string;
  delta: number;
  score: number | null;
  confidence: number | null;
  toolsProbability: number | null;
  toolsNeeded: boolean | null;
  fallback: string | null;
  latencyMs: number;
}

const rows: EvalRow[] = [];
for (const item of ROUTER_EVAL_SET) {
  const outcome = await routeChatModel({
    client,
    input: {
      text: item.text,
      referenceKinds: item.referenceKinds ?? [],
      slashCommand: item.slashCommand ?? null,
      surface: item.surface ?? 'chat',
    },
    defaultModel: DEFAULT_CHAT_MODEL,
    timeoutMs: ROUTING_TIMEOUT_MS,
  });
  const expected = expectedTier(item);
  const got = tierOfModel(outcome.model);
  rows.push({
    text: `${item.surface === 'prototype' ? '[prototype] ' : ''}${item.slashCommand ? `/${item.slashCommand} ` : ''}${item.text}`.trim(),
    label: item.reasoning,
    labelTools: item.tools,
    expected,
    got,
    model: outcome.model,
    delta: rank(got) - rank(expected),
    score: outcome.routing.answers?.reasoning.score ?? null,
    confidence: outcome.routing.answers?.reasoning.confidence ?? null,
    toolsProbability: outcome.routing.answers?.needsTools.probability ?? null,
    toolsNeeded: outcome.routing.toolsNeeded,
    fallback: outcome.routing.fallbackReason,
    latencyMs: outcome.routing.latencyMs,
  });
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  const fmt = (value: number | null) => (value === null ? '  - ' : value.toFixed(2));
  console.log('expect   got      score conf  tools fallback        ms   message');
  for (const row of rows) {
    const mark = row.delta < 0 ? 'LOW ' : row.delta > 0 ? 'high' : '    ';
    console.log(
      [
        row.expected.padEnd(8),
        row.got.padEnd(8),
        fmt(row.score),
        fmt(row.confidence),
        fmt(row.toolsProbability),
        (row.fallback ?? '').padEnd(14),
        String(row.latencyMs).padStart(4),
        mark,
        row.text.length > 70 ? `${row.text.slice(0, 69)}…` : row.text,
      ].join(' '),
    );
  }
}

const total = rows.length;
const count = (test: (row: EvalRow) => boolean) => rows.filter(test).length;
const pct = (n: number) => `${n}/${total} (${((100 * n) / total).toFixed(0)}%)`;
const latencies = rows.map((row) => row.latencyMs).sort((a, b) => a - b);
const answered = rows.filter((row) => row.toolsNeeded !== null);
const toolsAgree = answered.filter(
  (row) => row.toolsNeeded === (row.labelTools || row.text.includes('/')),
).length;

const summary = {
  messages: total,
  agreement: pct(count((row) => row.delta === 0)),
  routedBelowLabel: pct(count((row) => row.delta < 0)),
  routedAboveLabel: pct(count((row) => row.delta > 0)),
  fallbacks: pct(count((row) => row.fallback !== null)),
  toolsAnswerAgreement: `${toolsAgree}/${answered.length}`,
  latencyMs: {
    p50: latencies[Math.floor(total / 2)],
    p90: latencies[Math.floor(total * 0.9)],
    max: latencies[total - 1],
  },
};
console.error(JSON.stringify(summary, null, 2));
