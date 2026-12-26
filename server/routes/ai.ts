import { Router } from 'express';
import {
  AI_ACTIONS,
  AI_MAX_PROMPT,
  AI_MAX_TEXT,
  AI_PROMPT_ACTIONS,
  AI_PROVIDERS,
  AI_TEXT_ACTIONS,
} from '../../shared/types.ts';
import type { AiService } from '../ai.ts';
import type { AiConfig } from '../config.ts';
import { HttpError, RateLimiter, badRequest, currentUser, requireAuth, requireOneOf, requireString } from '../http.ts';

const HOUR = 60 * 60 * 1000;

export function aiRoutes(ai: AiService, config: AiConfig): Router {
  const router = Router();
  const limiter = new RateLimiter(config.requestsPerHour, HOUR);

  router.get('/', requireAuth, (req, res) => {
    // AI_REQUESTS_PER_HOUR=0 turns the assistant off.
    res.json({ providers: config.requestsPerHour > 0 ? ai.providers(currentUser(req).id) : [] });
  });

  router.post('/complete', requireAuth, async (req, res) => {
    const user = currentUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const provider = requireOneOf(body.provider, AI_PROVIDERS, 'provider');
    if (!ai.has(provider)) throw badRequest('That AI provider is not set up on this server.');
    const action = requireOneOf(body.action, AI_ACTIONS, 'action');
    const prompt = AI_PROMPT_ACTIONS.includes(action)
      ? requireString(body.prompt, 'An instruction', { max: AI_MAX_PROMPT })
      : '';
    let text = '';
    if (body.text !== undefined && body.text !== null && body.text !== '') {
      text = requireString(body.text, 'The text', { max: AI_MAX_TEXT, trim: false }).trim();
    }
    if (AI_TEXT_ACTIONS.includes(action) && !text) throw badRequest('Select some text, or write some first.');
    if (config.requestsPerHour <= 0) throw new HttpError(403, 'The AI assistant is turned off on this server.');
    if (!limiter.take(user.id)) throw new HttpError(429, 'You have used the AI assistant a lot in the last hour. Try again later.');
    const reply = await ai.complete(provider, action, prompt, text, user.id);
    res.json({ text: reply });
  });

  return router;
}
