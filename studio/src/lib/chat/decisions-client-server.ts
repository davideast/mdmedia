import { createFetchDecisionsClient, type ChatDecisionsClient } from './model-router';

/**
 * The Decisions client Studio Chat uses on the server, keyed from the
 * environment. With no key configured it returns a client that always fails,
 * which routing treats like any other error and answers with the default model.
 */
export function defaultDecisionsClient(): ChatDecisionsClient {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return {
      async create() {
        throw new Error('GEMINI_API_KEY environment variable is required.');
      },
    };
  }
  return createFetchDecisionsClient({ apiKey });
}
