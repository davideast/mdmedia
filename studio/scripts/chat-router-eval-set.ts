/**
 * Labelled Studio Chat messages for evaluating Auto model routing.
 *
 * `reasoning` is the amount of reasoning a person would expect the message to
 * need; `tools` is whether answering needs Studio tools. The evaluation derives
 * the expected tier from both, because routing never goes below the ordinary
 * tier when tools are needed or a slash command is present.
 */

export type EvalTier = 'light' | 'ordinary' | 'complex';

export interface RouterEvalCase {
  text: string;
  reasoning: EvalTier;
  tools: boolean;
  referenceKinds?: readonly string[];
  slashCommand?: string;
  /** Defaults to Studio Chat. Prototype builder turns always use tools. */
  surface?: 'chat' | 'prototype';
}

export const ROUTER_EVAL_SET: readonly RouterEvalCase[] = [
  // Light, answerable without Studio tools.
  { text: "thanks, that's perfect", reasoning: 'light', tools: false },
  { text: 'hey, what can you help me with here?', reasoning: 'light', tools: false },
  { text: 'What does bitrate mean?', reasoning: 'light', tools: false },
  { text: "what's the difference between a jump cut and a match cut?", reasoning: 'light', tools: false },
  { text: 'ok cool', reasoning: 'light', tools: false },
  { text: 'How long should a YouTube Short be?', reasoning: 'light', tools: false },
  { text: 'Is 24fps or 30fps more common for film?', reasoning: 'light', tools: false },

  // Light lookups and single actions that need Studio tools.
  { text: 'open my latest narration', reasoning: 'light', tools: true },
  { text: 'find the video called harbor sunrise', reasoning: 'light', tools: true },
  { text: 'play the rain ambience track', reasoning: 'light', tools: true },
  { text: 'how many storyboards do I have?', reasoning: 'light', tools: true },
  { text: 'drone shots', reasoning: 'light', tools: true, slashCommand: 'find' },
  { text: 'launch teaser storyboard', reasoning: 'light', tools: true, slashCommand: 'open' },
  { text: "what's this video's duration?", reasoning: 'light', tools: true, referenceKinds: ['video'] },
  { text: 'show me the images I made yesterday', reasoning: 'light', tools: true },

  // Ordinary requests: one item, one piece of media, a short passage.
  { text: 'Summarize this analysis in five bullet points', reasoning: 'ordinary', tools: true, referenceKinds: ['analysis'] },
  { text: 'Write a 30 second narration script introducing our spring product line', reasoning: 'ordinary', tools: true },
  { text: 'Generate an image of a foggy pine forest at dawn, wide angle', reasoning: 'ordinary', tools: true },
  { text: 'a red vintage bicycle leaning on a brick wall', reasoning: 'ordinary', tools: true, slashCommand: 'image' },
  { text: "Welcome back to the channel. Today we're testing three budget microphones.", reasoning: 'ordinary', tools: true, slashCommand: 'narrate' },
  { text: 'Rewrite the second paragraph of this doc so it sounds friendlier', reasoning: 'ordinary', tools: true, referenceKinds: ['tree-doc'] },
  { text: 'Make a calm 20 second piano loop for the intro', reasoning: 'ordinary', tools: true },
  { text: 'Explain what happens in this clip', reasoning: 'ordinary', tools: true, referenceKinds: ['video'] },
  { text: 'upbeat synthwave, 15 seconds', reasoning: 'ordinary', tools: true, slashCommand: 'music' },
  { text: 'Draft a short description for this video I can paste on YouTube', reasoning: 'ordinary', tools: true, referenceKinds: ['video'] },
  { text: 'Turn these notes into a tidy doc: buy tripod, book studio Thursday, send rough cut to Mia', reasoning: 'ordinary', tools: true },
  { text: '', reasoning: 'ordinary', tools: true, slashCommand: 'analyze', referenceKinds: ['video'] },
  { text: 'Give me three title ideas for a video about sourdough baking', reasoning: 'ordinary', tools: false },
  { text: "Explain the rule of thirds and when it's okay to break it", reasoning: 'ordinary', tools: false },

  // Complex: multi-step synthesis, comparison, critique, long or careful writing.
  { text: 'Compare these two cuts and tell me which has better pacing, then propose a re-edit plan with timestamps', reasoning: 'complex', tools: true, referenceKinds: ['cut', 'cut'] },
  { text: 'Go through all my narrations from this month, find the ones that mention pricing, and write a doc summarizing the inconsistencies between them', reasoning: 'complex', tools: true },
  { text: "Critique this storyboard's structure scene by scene and restructure it into a three-act arc, keeping the runtime under two minutes", reasoning: 'complex', tools: true, referenceKinds: ['storyboard'] },
  { text: 'Using this analysis and this doc, write a full 5 minute documentary script with narration, shot list and music cues', reasoning: 'complex', tools: true, referenceKinds: ['analysis', 'tree-doc'] },
  { text: 'Plan a four-part video series on home coffee brewing: outline each episode, list the shots, and draft narration for episode one', reasoning: 'complex', tools: true },
  { text: 'Read every doc in this tree and tell me where the spec contradicts itself, with a proposed fix for each contradiction', reasoning: 'complex', tools: true, referenceKinds: ['tree'] },
  { text: 'a detailed production plan that combines the storyboard, the two reference videos and the budget notes into a week-by-week schedule', reasoning: 'complex', tools: true, slashCommand: 'doc', referenceKinds: ['storyboard', 'video', 'video'] },
  { text: 'Why does the narration feel out of sync with the cut after 0:45? Check the analysis timestamps against the narration and work out what to change', reasoning: 'complex', tools: true, referenceKinds: ['analysis', 'narration', 'cut'] },
  { text: 'a small interactive quiz that tests viewers on the key points of this video, with scoring and a results screen', reasoning: 'complex', tools: true, slashCommand: 'prototype', referenceKinds: ['video'] },
  { text: 'Audit my library for duplicate or near-duplicate images and videos and recommend what to delete, grouped by project', reasoning: 'complex', tools: true },
  { text: 'Rewrite this whole script for a younger audience, keep every factual claim intact, and flag any claim you could not verify from the analysis', reasoning: 'complex', tools: true, referenceKinds: ['tree-doc', 'analysis'] },
  { text: 'Walk me through the trade-offs between shooting in log versus a baked-in look for a small documentary crew, and recommend a workflow for each budget level', reasoning: 'complex', tools: false },

  // Prototype builder: tiny tweaks and questions.
  { surface: 'prototype', text: 'make the heading say Split the bill', reasoning: 'light', tools: true },
  { surface: 'prototype', text: 'change the button colour to blue', reasoning: 'light', tools: true },
  { surface: 'prototype', text: 'what does the plus button do?', reasoning: 'light', tools: true },

  // Prototype builder: one contained feature or fix.
  { surface: 'prototype', text: 'add a dark mode toggle', reasoning: 'ordinary', tools: true },
  { surface: 'prototype', text: 'add a field for a custom tip percentage', reasoning: 'ordinary', tools: true },
  { surface: 'prototype', text: 'fix the bug where the total shows NaN when the bill is empty', reasoning: 'ordinary', tools: true },
  { surface: 'prototype', text: 'a simple tip calculator', reasoning: 'ordinary', tools: true },
  { surface: 'prototype', text: 'add a reset button that clears all fields', reasoning: 'ordinary', tools: true },

  // Prototype builder: multi-feature builds, wide changes, unclear bugs.
  { surface: 'prototype', text: 'build a kanban board with drag and drop, columns I can rename, and saving to local storage', reasoning: 'complex', tools: true },
  { surface: 'prototype', text: 'make a platformer game with a player that jumps, moving platforms, coins and a score, with three levels', reasoning: 'complex', tools: true },
  { surface: 'prototype', text: "build a quiz app from this video's analysis with scoring, a timer per question, a results screen and a review mode", reasoning: 'complex', tools: true, referenceKinds: ['analysis'] },
  { surface: 'prototype', text: 'refactor the app into separate components and add routing between a list view and a detail view, keeping all existing state', reasoning: 'complex', tools: true },
  { surface: 'prototype', text: "the preview is blank after my last change and I don't know why, find and fix it", reasoning: 'complex', tools: true },
  { surface: 'prototype', text: 'build a budgeting app with categories, monthly charts and CSV import', reasoning: 'complex', tools: true },
];
