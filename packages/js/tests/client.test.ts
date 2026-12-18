/**
 * Tests for AgentClient
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AgentClient } from '../src/core/client';
import {
  AuthenticationError,
  ValidationError,
  SessionNotFoundError,
  RateLimitError,
  OlbrainError,
  NotFoundError,
} from '../src/core/exceptions';

// Mock fetch
global.fetch = vi.fn();

describe('AgentClient', () => {
  let client: AgentClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new AgentClient({
      agentId: 'test-agent',
      apiKey: 'sk_live_test_key',
    });
  });

  describe('initialization', () => {
    it('should initialize with valid config', () => {
      expect(client).toBeDefined();
    });

    it('should throw on missing API key', () => {
      expect(() => {
        new AgentClient({
          agentId: 'test',
          apiKey: '',
        });
      }).toThrow(ValidationError);
    });

    it('should throw on invalid API key format', () => {
      expect(() => {
        new AgentClient({
          agentId: 'test',
          apiKey: 'invalid_key',
        });
      }).toThrow(ValidationError);
    });

    it('should throw on missing agent ID', () => {
      expect(() => {
        new AgentClient({
          agentId: '',
          apiKey: 'sk_live_test',
        });
      }).toThrow(ValidationError);
    });
  });

  describe('createSession', () => {
    it('should create a session', async () => {
      const mockResponse = { session_id: 'session-123' };
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const sessionId = await client.createSession({
        title: 'Test Session',
      });

      expect(sessionId).toBe('session-123');
    });

    it('should throw error if no session_id returned', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({}),
      });

      await expect(client.createSession()).rejects.toThrow();
    });

    it('should handle 401 auth errors', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'Unauthorized' }),
      });

      await expect(client.createSession()).rejects.toThrow(AuthenticationError);
    });

    it('should handle 429 rate limit errors', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Map([['Retry-After', '60']]),
        json: async () => ({ error: 'Rate limited' }),
      });

      try {
        await client.createSession();
      } catch (error) {
        expect(error).toBeInstanceOf(RateLimitError);
        if (error instanceof RateLimitError) {
          expect(error.retryAfter).toBe(60);
        }
      }
    });
  });

  describe('the Olbrain API (webhook.olbrain.com)', () => {
    const DOOR = 'https://webhook.olbrain.com';
    const ok = (body: unknown) => ({ ok: true, json: async () => body });

    it('sends chat to the agent webhook by default, with an ak_ key', async () => {
      const c = new AgentClient({ agentId: 'a1', apiKey: 'ak_test' });
      (global.fetch as any).mockResolvedValueOnce(ok({ session_id: 's1' }));
      await c.createSession();
      (global.fetch as any).mockResolvedValueOnce(ok({ session_id: 's1', response: 'Hi', success: true }));
      const reply = await c.sendAndWait('s1', 'Hello');
      const calls = (global.fetch as any).mock.calls;
      expect(calls[0][0]).toBe(`${DOOR}/api/agents/webhook/a1`);
      expect(calls[1][0]).toBe(`${DOOR}/api/agents/webhook/a1`);
      expect(JSON.parse(calls[1][1].body)).toMatchObject({ session_id: 's1', message: 'Hello' });
      expect(reply.text).toBe('Hi');
    });

    it('reads a session, its stats and its messages', async () => {
      const session = {
        session_id: 's1', status: 'active', created_at: 't0', last_message_at: 't2', message_count: 2,
        token_usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 }, metadata: {},
      };
      (global.fetch as any).mockResolvedValueOnce(ok(session)).mockResolvedValueOnce(ok(session))
        .mockResolvedValueOnce(ok({ messages: [{ message_id: 'm1', role: 'user', content: 'Hi', created_at: 't1' }] }));
      expect((await client.getSession('s1')).messageCount).toBe(2);
      expect(await client.getSessionStats('s1')).toEqual({
        sessionId: 's1', messageCount: 2, totalTokens: 12, createdAt: 't0', lastMessageAt: 't2',
      });
      expect(await client.getMessages('s1', 10)).toEqual([{ role: 'user', content: 'Hi', timestamp: 't1', metadata: undefined }]);
      const calls = (global.fetch as any).mock.calls;
      expect(calls[0][0]).toBe(`${DOOR}/api/agents/test-agent/sessions/s1`);
      expect(calls[0][1].method).toBe('GET');
      expect(calls[2][0]).toBe(`${DOOR}/api/agents/test-agent/sessions/s1/messages?limit=10`);
    });

    it('never sends a session mode (the runtime refuses "production")', async () => {
      (global.fetch as any).mockResolvedValueOnce(ok({ session_id: 's1' }));
      await client.createSession({ title: 'Hi' });
      expect(JSON.parse((global.fetch as any).mock.calls[0][1].body)).not.toHaveProperty('mode');
    });

    it("surfaces the API's error message", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false, status: 422, json: async () => ({ error: { code: 'upstream_error', message: "The agent couldn't complete this request." } }),
      });
      await expect(client.sendAndWait('s1', 'Hi')).rejects.toThrow("The agent couldn't complete this request.");
    });

    it('sends a signed user token as X-Olbrain-User-Token on chat calls, and only when given', async () => {
      (global.fetch as any).mockImplementation(async () => ok({ session_id: 's1', response: 'Hi', success: true }));
      await client.createSession({ userToken: 't-create' });
      await client.sendAndWait('s1', 'Hi', { userToken: 't-wait' });
      await client.send('s1', 'Hi', { userToken: 't-send' });
      await client.sendAndWait('s1', 'Hi');
      const sent = (global.fetch as any).mock.calls.map((c: any[]) => c[1].headers['X-Olbrain-User-Token']);
      expect(sent).toEqual(['t-create', 't-wait', 't-send', undefined]);
      // The token is a header, never the body.
      expect(JSON.parse((global.fetch as any).mock.calls[1][1].body)).not.toHaveProperty('userToken');
    });

    it('has no API to change or delete a session, so it says so without a request', async () => {
      await expect(client.updateSession('s1', { title: 'x' })).rejects.toThrow(OlbrainError);
      await expect(client.deleteSession('s1')).rejects.toThrow(/not supported/);
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('getSession', () => {
    it('should get session info', async () => {
      const mockResponse = {
        session_id: 'session-123',
        title: 'Test',
        status: 'active',
        created_at: '2024-01-01T00:00:00Z',
        message_count: 5,
        metadata: {},
      };

      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const session = await client.getSession('session-123');

      expect(session.sessionId).toBe('session-123');
      expect(session.title).toBe('Test');
      expect(session.messageCount).toBe(5);
    });

    it('should handle 404 session not found', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ error: 'Not found' }),
      });

      await expect(client.getSession('nonexistent')).rejects.toThrow(SessionNotFoundError);
    });
  });

  describe('person records', () => {
    const BASE = 'https://webhook.olbrain.com/api/agents/test-agent/tables/profiles/person';
    const ok = (body: unknown) => ({ ok: true, json: async () => body });
    const refused = (status: number, code: string) => ({
      ok: false, status, headers: new Headers(), json: async () => ({ error: { code, message: 'x' } }),
    });

    it('sets a record with the user id in the body, not the URL', async () => {
      (global.fetch as any).mockResolvedValueOnce(ok({ created: true, entry_id: 'e1', values: { name: 'Asha' } }));
      const r = await client.setPersonRecord('u-42', 'profiles', { name: 'Asha' });
      expect(r).toMatchObject({ created: true, entryId: 'e1', values: { name: 'Asha' } });
      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe(BASE);
      expect(init.method).toBe('PUT');
      expect(JSON.parse(init.body)).toEqual({ user_id: 'u-42', values: { name: 'Asha' } });
    });

    it('reads a record, and none yet is an empty array', async () => {
      (global.fetch as any).mockResolvedValueOnce(ok({ entries: [{ entry_id: 'e1', values: { name: 'Asha' } }] }));
      expect((await client.getPersonRecord('u-42', 'profiles'))[0].values).toEqual({ name: 'Asha' });
      expect((global.fetch as any).mock.calls[0][0]).toBe(`${BASE}/read`);
      (global.fetch as any).mockResolvedValueOnce(refused(404, 'person_not_found'));
      expect(await client.getPersonRecord('u-42', 'profiles')).toEqual([]);
    });

    it('a missing table is NotFoundError, not a session error', async () => {
      (global.fetch as any).mockResolvedValueOnce(refused(404, 'table_not_found'));
      await expect(client.getPersonRecord('u-42', 'profiles')).rejects.toThrow(NotFoundError);
    });
  });

  describe('sendAndWait', () => {
    it('should send message and return response', async () => {
      const mockResponse = {
        text: 'Hello user!',
        session_id: 'session-123',
        success: true,
        token_usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
        response_time_ms: 100,
      };

      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const response = await client.sendAndWait('session-123', 'Hi there');

      expect(response.text).toBe('Hello user!');
      expect(response.success).toBe(true);
      expect(response.tokenUsage?.totalTokens).toBe(15);
      expect(response.responseTimeMs).toBe(100);
    });

    it('should throw error for empty message', async () => {
      await expect(client.sendAndWait('session-123', '')).rejects.toThrow(
        ValidationError
      );
    });

    it('should respect custom timeout', async () => {
      (global.fetch as any).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  ok: true,
                  json: async () => ({ text: 'Ok', success: true }),
                }),
              100
            );
          })
      );

      const response = await client.sendAndWait('session-123', 'Hi', {
        timeout: 5000,
      });

      expect(response).toBeDefined();
    });
  });

  describe('send', () => {
    it('should send message without waiting', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({}),
      });

      await expect(client.send('session-123', 'Hello')).resolves.toBeUndefined();
    });

    it('should throw error for empty message', async () => {
      await expect(client.send('session-123', '')).rejects.toThrow(
        ValidationError
      );
    });
  });

  describe('error handling', () => {
    it('should handle network timeout', async () => {
      (global.fetch as any).mockImplementationOnce(() => {
        const error = new TypeError('Failed to fetch');
        error.message = 'aborted';
        throw error;
      });

      await expect(client.createSession()).rejects.toThrow();
    });

    it('should include headers in requests', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ session_id: 'test' }),
      });

      await client.createSession();

      const callArgs = (global.fetch as any).mock.calls[0];
      const headers = callArgs[1].headers;

      expect(headers['Authorization']).toContain('Bearer sk_live_test_key');
      expect(headers['X-Agent-ID']).toBe('test-agent');
      expect(headers['Content-Type']).toBe('application/json');
    });
  });

  describe('resends (a resend is answered from the first reply)', () => {
    const ok = (body: any) => ({ ok: true, status: 200, json: async () => body });
    const fail = (status: number, code?: string) => ({
      ok: false, status, statusText: 'err', headers: new Map(), json: async () => ({ error: { code, message: code || 'err' } }),
    });
    const headersOf = (i: number) => (global.fetch as any).mock.calls[i][1].headers;

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => { vi.useRealTimers(); (global.fetch as any).mockReset(); });

    it('resends a message after a 502 under its own Idempotency-Key, inside a conversation too', async () => {
      (global.fetch as any).mockResolvedValueOnce(fail(502, 'upstream_error')).mockResolvedValueOnce(ok({ response: 'Hi', session_id: 's1' }));
      const sent = client.sendAndWait('s1', 'Hello');
      await vi.runAllTimersAsync();
      expect((await sent).text).toBe('Hi');
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect((global.fetch as any).mock.calls[0][1].body).toBe((global.fetch as any).mock.calls[1][1].body);
      expect(headersOf(0)['Idempotency-Key']).toMatch(/.{16,}/);
      expect(headersOf(1)['Idempotency-Key']).toBe(headersOf(0)['Idempotency-Key']);
    });

    it('the same words sent twice are two messages, each with its own key', async () => {
      (global.fetch as any).mockResolvedValue(ok({ response: 'ok', session_id: 's1' }));
      await client.sendAndWait('s1', 'yes');
      await client.sendAndWait('s1', 'yes');
      expect(headersOf(0)['Idempotency-Key']).not.toBe(headersOf(1)['Idempotency-Key']);
    });

    it('resends after a timeout and after message_in_progress, but not after agent_archived', async () => {
      const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
      (global.fetch as any).mockRejectedValueOnce(abort).mockResolvedValueOnce(fail(409, 'message_in_progress')).mockResolvedValueOnce(ok({ response: 'Hi', session_id: 's1' }));
      const sent = client.sendAndWait('s1', 'Hello');
      await vi.runAllTimersAsync();
      expect((await sent).text).toBe('Hi');
      expect(global.fetch).toHaveBeenCalledTimes(3);

      (global.fetch as any).mockClear();
      (global.fetch as any).mockResolvedValueOnce(fail(409, 'agent_archived'));
      await expect(client.sendAndWait('s1', 'Hello')).rejects.toMatchObject({ statusCode: 409, code: 'agent_archived' });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('gives up after maxRetries and throws the last error', async () => {
      (global.fetch as any).mockResolvedValue(fail(503));
      const sent = client.sendAndWait('s1', 'Hello').catch((e) => e);
      await vi.runAllTimersAsync();
      expect(await sent).toMatchObject({ statusCode: 503 });
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('never resends with maxRetries: 0, nor a 4xx about the request', async () => {
      const once = new AgentClient({ agentId: 'test-agent', apiKey: 'sk_live_test_key', maxRetries: 0 });
      (global.fetch as any).mockResolvedValueOnce(fail(502));
      await expect(once.sendAndWait('s1', 'Hello')).rejects.toMatchObject({ statusCode: 502 });
      (global.fetch as any).mockResolvedValueOnce(fail(422, 'idempotency_key_reused'));
      await expect(client.sendAndWait('s1', 'Hello')).rejects.toMatchObject({ statusCode: 422 });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('a new conversation carries one Idempotency-Key, the same on every resend', async () => {
      (global.fetch as any).mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(ok({ session_id: 's9' }));
      const created = client.createSession({ title: 'Hi' });
      await vi.runAllTimersAsync();
      expect(await created).toBe('s9');
      const key = headersOf(0)['Idempotency-Key'];
      expect(key).toMatch(/.{16,}/);
      expect(headersOf(1)['Idempotency-Key']).toBe(key);
    });

    it('sends your own idempotencyKey, and never one on a read', async () => {
      (global.fetch as any).mockResolvedValueOnce(ok({ response: 'Hi', session_id: 's1' })).mockResolvedValueOnce(ok({ messages: [] }));
      await client.sendAndWait('s1', 'Hello', { idempotencyKey: 'msg-42' });
      await client.getMessages('s1');
      expect(headersOf(0)['Idempotency-Key']).toBe('msg-42');
      expect(headersOf(1)['Idempotency-Key']).toBeUndefined();
    });
  });
});
