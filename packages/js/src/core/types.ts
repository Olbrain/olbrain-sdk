/**
 * Core Types for Olbrain JavaScript SDK
 * Matches Python SDK data models for consistency
 */

/**
 * Configuration for AgentClient
 */
export interface AgentConfig {
  agentId: string;
  apiKey: string;
  baseUrl?: string;
  /**
   * How many times a chat message is resent after a timeout, a network error,
   * a 502/503/504 or a 409 message_in_progress (default 2; 0 turns it off).
   * A resend is answered from the first reply, never twice.
   */
  maxRetries?: number;
}

/**
 * Options for creating a new session
 */
export interface CreateSessionOptions {
  title?: string;
  userId?: string;
  metadata?: Record<string, any>;
  /**
   * Your signed-in user's token, signed on YOUR server with the agent's
   * sign-in secret (HS256 JWT with `sub` and `exp`, at most 24 h). The agent
   * then knows the person: per-person tables and memory carry across visits.
   * Sent as the `X-Olbrain-User-Token` header. Server-side only.
   */
  userToken?: string;
  /** Sent as the `Idempotency-Key` header. One is made for you when you don't pass it. */
  idempotencyKey?: string;
}

/**
 * Options for updating a session
 */
export interface SessionUpdates {
  title?: string;
  metadata?: Record<string, any>;
  status?: 'active' | 'archived';
}

/**
 * Options for sending messages
 */
export interface SendOptions {
  metadata?: Record<string, any>;
  timeout?: number;
  /**
   * Your signed-in user's token, signed on YOUR server with the agent's
   * sign-in secret (HS256 JWT with `sub` and `exp`, at most 24 h). The agent
   * then knows the person: per-person tables and memory carry across visits.
   * Sent as the `X-Olbrain-User-Token` header. Server-side only.
   */
  userToken?: string;
  /**
   * Sent as the `Idempotency-Key` header: pass the same key when YOU resend a
   * message (a "Tap to retry" button), and the first reply comes back instead
   * of a second one. The SDK's own retries are already covered.
   */
  idempotencyKey?: string;
}

/**
 * Token usage statistics
 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost?: number;
}

/**
 * Session information
 */
export interface SessionInfo {
  sessionId: string;
  title: string;
  status: 'active' | 'archived';
  createdAt: string;
  messageCount: number;
  userId?: string;
  metadata: Record<string, any>;
}

/**
 * Session statistics
 */
export interface SessionStats {
  sessionId: string;
  messageCount: number;
  totalTokens: number;
  createdAt: string;
  lastMessageAt?: string;
}

/** One of your user's rows in an agent's per-person table. */
export interface PersonRecord {
  entryId: string;
  values: Record<string, unknown>;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/**
 * Chat response from the agent
 */
export interface ChatResponse {
  text: string;
  sessionId: string;
  success: boolean;
  tokenUsage?: TokenUsage;
  modelUsed?: string;
  responseTimeMs?: number;
  error?: string;
}

/**
 * Message in a conversation
 */
export interface Message {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  metadata?: Record<string, any>;
}

/**
 * Callback for message events
 */
export type MessageCallback = (message: Message) => void;

/**
 * Callback for error events
 */
export type ErrorCallback = (error: Error) => void;

/**
 * Configuration for streaming
 */
export interface StreamConfig {
  sessionId: string;
  apiKey: string;
  agentId: string;
  baseUrl: string;
}

/**
 * Widget configuration
 */
export interface WidgetConfig {
  agentId: string;
  apiKey: string;

  // UI Options
  position?: 'bottom-right' | 'bottom-left' | 'custom';
  theme?: 'light' | 'dark' | 'auto';
  primaryColor?: string;
  title?: string;
  greeting?: string;
  placeholder?: string;

  // Behavior
  autoOpen?: boolean;
  persistSession?: boolean;

  // Advanced
  target?: string | HTMLElement;
  onMessage?: MessageCallback;
  baseUrl?: string;
}
