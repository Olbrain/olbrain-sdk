/**
 * Main AgentClient class for communicating with Olbrain agents
 */

import {
  AgentConfig,
  CreateSessionOptions,
  SessionUpdates,
  SendOptions,
  ChatResponse,
  Message,
  MessageCallback,
  SessionInfo,
  SessionStats,
  PersonRecord,
  ErrorCallback,
} from './types';
import {
  OlbrainError,
  AuthenticationError,
  SessionNotFoundError,
  RateLimitError,
  NetworkError,
  ValidationError,
  NotFoundError,
} from './exceptions';
import { validateApiKey, validateAgentId, formatAuthHeader } from './utils';
import { StreamManager } from './streaming';

// The Olbrain API. The old run.app host this SDK defaulted to no longer exists.
const DEFAULT_BASE_URL = 'https://webhook.olbrain.com';
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RETRIES = 2;

/** A new Idempotency-Key: crypto.randomUUID where the runtime has it. */
function newIdempotencyKey(): string {
  return globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

/** A failed chat send that may succeed when sent again. Never a 4xx about the request itself. */
function isRetryable(error: unknown): boolean {
  if ((error as Error)?.name === 'AbortError') return true;
  if (!(error instanceof NetworkError)) return false;
  if (error.statusCode === undefined) return true;
  return [502, 503, 504].includes(error.statusCode)
    || (error.statusCode === 409 && error.code === 'message_in_progress');
}

/**
 * Main API client for interacting with Olbrain agents
 */
export class AgentClient {
  private config: Required<AgentConfig>;
  private streamManager: StreamManager;

  constructor(config: AgentConfig) {
    validateApiKey(config.apiKey);
    validateAgentId(config.agentId);

    this.config = {
      agentId: config.agentId,
      apiKey: config.apiKey,
      baseUrl: (config.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, ''),
      maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
    };

    this.streamManager = new StreamManager();
  }

  /**
   * Create a new session
   */
  async createSession(options?: CreateSessionOptions): Promise<string> {
    const payload: Record<string, any> = {
      message: options?.title || 'Chat Session',
      response_mode: 'sync',
    };

    if (options?.userId) {
      payload.user_id = options.userId;
    }
    if (options?.metadata) {
      payload.metadata = options.metadata;
    }

    const response = await this._chat(payload, DEFAULT_TIMEOUT_MS, options?.userToken, options?.idempotencyKey);

    if (!response.session_id) {
      throw new OlbrainError('Failed to create session: no session_id returned');
    }

    return response.session_id;
  }

  /**
   * Get session information
   */
  async getSession(sessionId: string): Promise<SessionInfo> {
    return this._parseSessionInfo(await this._request('GET', this._sessionPath(sessionId)));
  }

  /**
   * The Olbrain API has no endpoint to change a session.
   */
  async updateSession(_sessionId: string, _updates: SessionUpdates): Promise<SessionInfo> {
    throw new OlbrainError('updateSession is not supported: the Olbrain API has no endpoint to change a session');
  }

  /**
   * The Olbrain API has no endpoint to delete a session.
   */
  async deleteSession(_sessionId: string): Promise<void> {
    throw new OlbrainError('deleteSession is not supported: the Olbrain API has no endpoint to delete a session');
  }

  /**
   * Get messages from a session, oldest first (at most 200)
   */
  async getMessages(sessionId: string, limit?: number): Promise<Message[]> {
    const response = await this._request('GET', `${this._sessionPath(sessionId)}/messages?limit=${limit || 100}`);
    return (response.messages || []).map((msg: any) => ({
      role: msg.role,
      content: msg.content,
      timestamp: msg.created_at,
      metadata: msg.metadata,
    }));
  }

  /**
   * Get session statistics
   */
  async getSessionStats(sessionId: string): Promise<SessionStats> {
    const response = await this._request('GET', this._sessionPath(sessionId));
    return {
      sessionId: response.session_id,
      messageCount: response.message_count,
      totalTokens: response.token_usage?.total_tokens,
      createdAt: response.created_at,
      lastMessageAt: response.last_message_at,
    };
  }

  /**
   * Create or update your user's row in one of the agent's per-person tables, so the
   * agent already knows it when that user chats (signed in with the same `sub` as
   * `userId`). Fields not sent are kept; '' or null clears one. `table` is the
   * table's name as a slug ('profiles').
   */
  async setPersonRecord(
    userId: string,
    table: string,
    values: Record<string, unknown>
  ): Promise<PersonRecord & { created: boolean }> {
    const r = await this._request('PUT', this._personPath(table), { user_id: userId, values });
    return { created: r.created === true, ...this._parsePersonRecord(r) };
  }

  /**
   * Your user's rows in one of the agent's per-person tables, oldest first (usually
   * one). An empty array when the table has no row for them yet.
   */
  async getPersonRecord(userId: string, table: string): Promise<PersonRecord[]> {
    try {
      const r = await this._request('POST', `${this._personPath(table)}/read`, { user_id: userId });
      return (r.entries || []).map((e: any) => this._parsePersonRecord(e));
    } catch (error) {
      if (error instanceof NotFoundError && error.code === 'person_not_found') return [];
      throw error;
    }
  }

  /**
   * Send a message and wait for response
   */
  async sendAndWait(
    sessionId: string,
    message: string,
    options?: SendOptions
  ): Promise<ChatResponse> {
    if (!message) {
      throw new ValidationError('Message cannot be empty');
    }

    const payload: Record<string, any> = {
      session_id: sessionId,
      message: message.trim(),
      response_mode: 'sync',
    };

    if (options?.metadata) {
      payload.metadata = options.metadata;
    }

    const timeout = options?.timeout || DEFAULT_TIMEOUT_MS;

    const response = await this._chat(payload, timeout, options?.userToken, options?.idempotencyKey);

    return {
      text: response.response || response.text || '',
      sessionId: response.session_id,
      success: response.success !== false,
      tokenUsage: response.token_usage ? {
        promptTokens: response.token_usage.prompt_tokens,
        completionTokens: response.token_usage.completion_tokens,
        totalTokens: response.token_usage.total_tokens,
        cost: response.token_usage.cost,
      } : undefined,
      modelUsed: response.model_used,
      responseTimeMs: response.response_time_ms,
      error: response.error,
    };
  }

  /**
   * Send a message (fire and forget)
   */
  async send(sessionId: string, message: string, options?: Pick<SendOptions, 'userToken' | 'idempotencyKey'>): Promise<void> {
    if (!message) {
      throw new ValidationError('Message cannot be empty');
    }

    await this._chat({
      session_id: sessionId,
      message: message.trim(),
      response_mode: 'sync',
    }, DEFAULT_TIMEOUT_MS, options?.userToken, options?.idempotencyKey);
  }

  /**
   * Start listening for messages via SSE streaming
   */
  async listen(
    sessionId: string,
    onMessage: MessageCallback,
    onError?: ErrorCallback
  ): Promise<void> {
    await this.streamManager.startStream(
      sessionId,
      {
        sessionId,
        apiKey: this.config.apiKey,
        agentId: this.config.agentId,
        baseUrl: this.config.baseUrl,
      },
      onMessage,
      onError
    );
  }

  /**
   * Stop listening for messages
   */
  stopListening(sessionId: string): void {
    this.streamManager.stopStream(sessionId);
  }

  /**
   * Close client and clean up resources
   */
  close(): void {
    this.streamManager.stopAllStreams();
  }

  /**
   * One chat message, resent on a timeout, a network error, a 502/503/504 or a
   * 409 message_in_progress. The API answers a resend from the first reply,
   * so a resend is never answered or charged twice. Within a conversation it
   * matches the resend by session_id; a message without one (a new
   * conversation) gets an Idempotency-Key, the same on every resend. A key is
   * not added otherwise: a request with a key is matched by that key alone,
   * which would stop the API catching a resend made by a new call.
   */
  private async _chat(payload: Record<string, any>, timeout: number, userToken?: string, idempotencyKey?: string): Promise<any> {
    const key = idempotencyKey ?? (payload.session_id ? undefined : newIdempotencyKey());
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._request('POST', this._chatPath(), payload, timeout, userToken, key);
      } catch (error) {
        if (attempt >= this.config.maxRetries || !isRetryable(error)) throw error;
        const waitMs = (error as NetworkError).code === 'message_in_progress' ? 5000 : 1000 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }

  private _chatPath(): string {
    return `/api/agents/webhook/${encodeURIComponent(this.config.agentId)}`;
  }

  // The user id goes in the body, never the URL, so it stays out of request logs.
  private _personPath(table: string): string {
    return `/api/agents/${encodeURIComponent(this.config.agentId)}/tables/${encodeURIComponent(table)}/person`;
  }

  private _parsePersonRecord(e: any): PersonRecord {
    return { entryId: e.entry_id, values: e.values || {}, createdAt: e.created_at, updatedAt: e.updated_at };
  }

  private _sessionPath(sessionId: string): string {
    return `/api/agents/${encodeURIComponent(this.config.agentId)}/sessions/${encodeURIComponent(sessionId)}`;
  }

  /**
   * Helper method to make HTTP requests
   */
  private async _request(
    method: string,
    path: string,
    payload?: any,
    timeout: number = DEFAULT_TIMEOUT_MS,
    userToken?: string,
    idempotencyKey?: string
  ): Promise<any> {
    const url = `${this.config.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Authorization': formatAuthHeader(this.config.apiKey),
      'X-Agent-ID': this.config.agentId,
    };
    if (userToken) headers['X-Olbrain-User-Token'] = userToken;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await fetch(url, {
        method,
        headers,
        body: payload ? JSON.stringify(payload) : undefined,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // Handle HTTP errors
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        // The Olbrain API answers {error: {code, message}}.
        const errorMessage = errorData.error?.message || errorData.error || errorData.message || response.statusText;

        if (response.status === 401 || response.status === 403) {
          throw new AuthenticationError(errorMessage);
        } else if (response.status === 404 && path.includes('/tables/')) {
          // A person-record call: the code says what is missing (table, person).
          throw new NotFoundError(errorData.error?.code, errorMessage);
        } else if (response.status === 404) {
          throw new SessionNotFoundError(payload?.session_id || 'unknown');
        } else if (response.status === 429) {
          const retryAfter = response.headers.get('Retry-After');
          throw new RateLimitError(errorMessage, retryAfter ? parseInt(retryAfter) : undefined);
        } else {
          throw new NetworkError(errorMessage, response.status, errorData.error?.code);
        }
      }

      return await response.json();
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof OlbrainError) {
        throw error;
      }

      if (error instanceof TypeError) {
        if (error.message.includes('aborted')) {
          throw new OlbrainError(`Request timeout after ${timeout}ms`);
        }
        throw new NetworkError(error.message);
      }

      throw error;
    }
  }

  /**
   * Helper to parse session info from response
   */
  private _parseSessionInfo(data: any): SessionInfo {
    return {
      sessionId: data.session_id,
      title: data.title,
      status: data.status || 'active',
      createdAt: data.created_at,
      messageCount: data.message_count || 0,
      userId: data.user_id,
      metadata: data.metadata || {},
    };
  }
}
