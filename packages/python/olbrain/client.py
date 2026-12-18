"""
Olbrain Python SDK - Fixed Client (OPTION B)
Clean API for agent interaction with real-time message streaming

FIXES:
- Uses webhook endpoint for all operations (no fake /sessions/* endpoints)
- Backend manages sessions internally via webhook
- Preserves all original functionality (streaming, session management, etc.)
- send_and_wait() now works correctly
"""

import os
import requests
import logging
import time
import uuid
from urllib.parse import quote
from typing import Callable, Optional, Dict, Any, List

logger = logging.getLogger(__name__)

# Import SDK components with proper fallback handling
try:
    from .streaming import MessageStream
    from .session import ChatResponse, SessionInfo, TokenUsage
    from .exceptions import (
        OlbrainError,
        AuthenticationError,
        NetworkError,
        SessionNotFoundError,
        RateLimitError
    )
except ImportError as import_error:
    # Only catch missing module errors, not syntax errors or other issues
    if 'cannot import' in str(import_error) or 'No module named' in str(import_error):
        logger.warning(f'SDK modules not available, using fallback classes: {import_error}')
        
        # Fallback exception classes
        class OlbrainError(Exception): 
            """Base exception for Olbrain SDK"""
            pass
        
        class AuthenticationError(OlbrainError): 
            """Authentication failed"""
            pass
        
        class NetworkError(OlbrainError): 
            """Network request failed"""
            pass
        
        class SessionNotFoundError(OlbrainError): 
            """Session not found"""
            pass
        
        class RateLimitError(OlbrainError):
            """Rate limit exceeded"""
            def __init__(self, message, retry_after=None):
                super().__init__(message)
                self.retry_after = retry_after
        
        # Fallback data classes
        class TokenUsage:
            """Token usage statistics"""
            def __init__(self, prompt_tokens=0, completion_tokens=0, total_tokens=0):
                self.prompt_tokens = prompt_tokens
                self.completion_tokens = completion_tokens
                self.total_tokens = total_tokens
        
        class ChatResponse:
            """Agent chat response"""
            def __init__(self, text, session_id, token_usage=None, model_used=None):
                self.text = text
                self.session_id = session_id
                self.token_usage = token_usage or TokenUsage()
                self.model_used = model_used
            
            @classmethod
            def from_dict(cls, data, session_id):
                return cls(
                    text=data.get('response', ''),
                    session_id=session_id,
                    token_usage=TokenUsage(
                        prompt_tokens=data.get('token_usage', {}).get('prompt_tokens', 0),
                        completion_tokens=data.get('token_usage', {}).get('completion_tokens', 0),
                        total_tokens=data.get('token_usage', {}).get('total_tokens', 0)
                    ),
                    model_used=data.get('model_used')
                )
        
        class SessionInfo:
            """Session information"""
            def __init__(self, session_id, title=None, message_count=0, metadata=None):
                self.session_id = session_id
                self.title = title
                self.message_count = message_count
                self.metadata = metadata or {}
            
            @classmethod
            def from_dict(cls, data):
                return cls(
                    session_id=data.get('session_id'),
                    title=data.get('title'),
                    message_count=data.get('message_count', 0),
                    metadata=data.get('metadata', {})
                )
        
        class MessageStream:
            """Placeholder - streaming not available without full SDK"""
            def __init__(self, agent_url, api_key, session_id, on_message):
                self.session_id = session_id
                logger.warning('Streaming requires full SDK installation')
            
            def start(self): 
                raise NotImplementedError('Streaming requires full SDK installation')
            
            def stop(self): 
                pass
    else:
        # Re-raise if it's a different kind of import error (syntax error, etc.)
        raise


class AgentClient:
    """
    Fixed client for interacting with Olbrain agents

    CRITICAL FIX: All operations now use the webhook endpoint correctly.
    The backend manages sessions internally - we just pass session_id as metadata.

    Example:
        >>> from olbrain import AgentClient
        >>>
        >>> client = AgentClient(agent_id="agent-123", api_key="sk_live_...")
        >>>
        >>> # Create session - backend creates it via webhook
        >>> session = client.create_session(title="My Chat")
        >>>
        >>> # Send message - uses same webhook endpoint
        >>> response = client.send_and_wait(session, "Hello!")
        >>> print(response.text)
    """

    def __init__(
        self,
        agent_id: str,
        api_key: str,
        agent_url: Optional[str] = None,
        max_retries: int = 2
    ):
        """
        Initialize Olbrain client

        Args:
            agent_id: Agent identifier
            api_key: Access key (ak_…); 'sk_live_', 'org_live_', 'sk_' and 'org_' are also accepted
            agent_url: Optional API base URL. Falls back to the OLBRAIN_AGENT_URL
                environment variable, then https://webhook.olbrain.com
            max_retries: How many times a chat message is resent after a timeout, a
                connection error, a 502/503/504 or a 409 message_in_progress (default 2;
                0 turns it off). A resend is answered from the first reply, never twice.

        Raises:
            ValueError: If agent_id or api_key is invalid
        """
        if not agent_id:
            raise ValueError("agent_id is required")

        valid_prefixes = ('ak_', 'sk_live_', 'org_live_', 'sk_', 'org_')
        if not api_key or not api_key.startswith(valid_prefixes):
            raise ValueError(
                "Invalid API key - must start with 'ak_', 'sk_live_', 'org_live_', 'sk_', or 'org_'"
            )

        self.agent_id = agent_id
        self.api_key = api_key
        self.max_retries = max_retries

        # Explicit argument, then OLBRAIN_AGENT_URL, then the Olbrain API
        agent_url = agent_url or os.environ.get("OLBRAIN_AGENT_URL") or "https://webhook.olbrain.com"
        self.agent_url = agent_url.rstrip('/')

        self._streams = {}  # session_id -> MessageStream
        self._running = False

        logger.info(f"AgentClient initialized for {agent_id}")

    def create_session(
        self,
        on_message: Callable = None,
        title: str = None,
        user_id: str = None,
        metadata: Dict[str, Any] = None,
        mode: str = "production",
        description: str = None,
        user_token: str = None,
        idempotency_key: str = None
    ) -> str:
        """
        Create new session via webhook endpoint.

        FIXED: Now uses webhook endpoint correctly. Backend creates the session
        and returns session_id in response.

        Args:
            on_message: Optional callback function(message_dict) for real-time messages
            title: Optional title for the session
            user_id: Optional user identifier for tracking
            metadata: Optional metadata dict
            mode: Kept for compatibility and not sent: the Olbrain API always serves the published agent
            description: Optional session description
            user_token: Optional signed-in user's token, signed on your server with the
                agent's sign-in secret (HS256 JWT with `sub` and `exp`, at most 24 h).
                The agent then knows the person across visits. Sent as X-Olbrain-User-Token.
            idempotency_key: Optional Idempotency-Key. Pass the same key when YOU resend
                a message (a "Tap to retry" button) and the first reply comes back instead
                of a second one. The SDK's own resends are already covered.

        Returns:
            session_id (string)

        Raises:
            OlbrainError: If session creation fails
            AuthenticationError: If API key is invalid
        """
        if mode not in ['development', 'testing', 'production']:
            raise ValueError("mode must be 'development', 'testing', or 'production'")

        try:
            # Build request payload
            request_metadata = metadata.copy() if metadata else {}
            if description:
                request_metadata['session_description'] = description

            payload = {
                'message': title or "New Session",
                'response_mode': 'sync'
            }
            if user_id:
                payload['user_id'] = user_id
            if request_metadata:
                payload['metadata'] = request_metadata

            # Create session via webhook endpoint
            response = self._post_chat(payload, 30, user_token, idempotency_key, "create session")

            data = response.json()
            session_id = data.get('session_id')

            if not session_id:
                raise OlbrainError("No session_id in response")

            logger.info(f"Created session {session_id}")

            # Start listening for messages if callback provided
            if on_message:
                self.listen(session_id, on_message)

            return session_id

        except requests.exceptions.RequestException as e:
            raise NetworkError(f"Network error creating session: {e}")

    def send(
        self,
        session_id: str,
        message: str,
        user_id: str = None,
        metadata: Dict[str, Any] = None,
        model: str = None,
        mode: str = "production",
        user_token: str = None,
        idempotency_key: str = None
    ) -> Dict[str, Any]:
        """
        Send message to agent via webhook.

        FIXED: Uses webhook endpoint with session_id instead of fake /sessions/* endpoint.

        Args:
            session_id: Session identifier
            message: Message text to send
            user_id: Optional user identifier
            metadata: Optional message metadata
            model: Optional model override (e.g., 'gpt-4', 'claude-3-opus')
            mode: Kept for compatibility and not sent: the Olbrain API always serves the published agent
            user_token: Optional signed-in user's token, signed on your server with the
                agent's sign-in secret (HS256 JWT with `sub` and `exp`, at most 24 h).
                The agent then knows the person across visits. Sent as X-Olbrain-User-Token.
            idempotency_key: Optional Idempotency-Key. Pass the same key when YOU resend
                a message (a "Tap to retry" button) and the first reply comes back instead
                of a second one. The SDK's own resends are already covered.

        Returns:
            Response dict with success, response, token_usage, etc.

        Raises:
            ValueError: If message is empty
            OlbrainError: If send fails
        """
        if not message or not message.strip():
            raise ValueError("Message cannot be empty")

        try:
            payload = {
                'session_id': session_id,
                'message': message.strip(),
                'response_mode': 'sync'
            }
            if user_id:
                payload['user_id'] = user_id
            if metadata:
                payload['metadata'] = metadata
            if model:
                payload['model'] = model

            response = self._post_chat(payload, 120, user_token, idempotency_key, "send message")
            
            # Only parse if response was successful
            if response.status_code == 200:
                data = response.json()
            else:
                # This shouldn't happen if _handle_response_errors works correctly
                raise OlbrainError(f"Unexpected status code {response.status_code}")
            
            logger.debug(f"Sent message to session {session_id}")
            return data

        except requests.exceptions.RequestException as e:
            raise NetworkError(f"Network error sending message: {e}")

    def send_and_wait(
        self,
        session_id: str,
        message: str,
        user_id: str = None,
        metadata: Dict[str, Any] = None,
        model: str = None,
        timeout: int = 120,
        user_token: str = None,
        idempotency_key: str = None
    ) -> ChatResponse:
        """
        Send message and wait for response (synchronous).

        FIXED: Now uses webhook endpoint instead of non-existent /sessions/{id}/messages

        Args:
            session_id: Session identifier
            message: Message text to send
            user_id: Optional user identifier
            metadata: Optional message metadata
            model: Optional model override
            timeout: Request timeout in seconds (default: 120)
            user_token: Optional signed-in user's token, signed on your server with the
                agent's sign-in secret (HS256 JWT with `sub` and `exp`, at most 24 h).
                The agent then knows the person across visits. Sent as X-Olbrain-User-Token.
            idempotency_key: Optional Idempotency-Key. Pass the same key when YOU resend
                a message (a "Tap to retry" button) and the first reply comes back instead
                of a second one. The SDK's own resends are already covered.

        Returns:
            ChatResponse with text, token_usage, model_used, etc.

        Raises:
            ValueError: If message is empty
            OlbrainError: If send fails
        """
        if not message or not message.strip():
            raise ValueError("Message cannot be empty")

        try:
            # CRITICAL FIX: Use webhook endpoint, not /sessions/{id}/messages
            payload = {
                'session_id': session_id,
                'message': message.strip(),
                'response_mode': 'sync'
            }
            if user_id:
                payload['user_id'] = user_id
            if metadata:
                payload['metadata'] = metadata
            if model:
                payload['model'] = model

            response = self._post_chat(payload, timeout, user_token, idempotency_key, "send message")
            
            # Only parse if response was successful
            if response.status_code == 200:
                data = response.json()
                logger.debug(f"Received response for session {session_id}")
                return ChatResponse.from_dict(data, session_id)
            else:
                # This shouldn't happen if _handle_response_errors works correctly
                raise OlbrainError(f"Unexpected status code {response.status_code}")

        except requests.exceptions.RequestException as e:
            raise NetworkError(f"Network error sending message: {e}")

    def listen(self, session_id: str, on_message: Callable):
        """
        Start listening for messages on existing session

        Args:
            session_id: Session to listen to
            on_message: Callback function(message_dict) for messages
        """
        if session_id in self._streams:
            logger.warning(f"Already listening to session {session_id}")
            return

        stream = MessageStream(
            agent_url=self.agent_url,
            api_key=self.api_key,
            session_id=session_id,
            on_message=on_message,
            agent_id=self.agent_id
        )
        stream.start()
        self._streams[session_id] = stream

        logger.info(f"Started listening to session {session_id}")

    def run(self):
        """
        Block forever and process message callbacks

        Call this to keep your program running and receive messages.
        Press Ctrl+C to exit gracefully.
        """
        self._running = True
        logger.info("Client running - press Ctrl+C to exit")

        try:
            while self._running:
                time.sleep(1)
        except KeyboardInterrupt:
            logger.info("Received interrupt signal, shutting down...")
            self.close()

    def close(self):
        """
        Stop all streams and cleanup resources
        """
        logger.info("Closing client...")
        self._running = False

        for session_id, stream in list(self._streams.items()):
            stream.stop()

        self._streams.clear()
        logger.info("Client closed")

    def __enter__(self):
        """Context manager entry"""
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        """Context manager exit"""
        self.close()

    def __repr__(self) -> str:
        return f"AgentClient(agent_id={self.agent_id})"

    # -------------------------------------------------------------------------
    # Session Management Methods - FIXED to use webhook
    # 
    # IMPORTANT: These methods use webhook 'action' parameters to interact with sessions.
    # 
    # Required backend actions:
    #   - 'get_session_info': Retrieve session details
    #   - 'update_session': Modify session metadata/title
    #   - 'delete_session': Archive/remove session
    #   - 'get_stats': Get token usage and statistics
    #   - 'get_messages': Retrieve message history
    #
    # If your backend does not support these actions, these methods may return errors
    # or unexpected results. Verify backend implementation supports these actions before use.
    # For basic messaging, use create_session() and send_and_wait() which always work.
    # -------------------------------------------------------------------------

    def get_session(self, session_id: str) -> SessionInfo:
        """
        Get session details.

        Raises:
            SessionNotFoundError: If the session doesn't exist (or belongs to another agent)
        """
        return SessionInfo.from_dict(self._get(self._session_url(session_id), "get session"))

    def update_session(self, session_id: str, title: str = None, metadata: Dict[str, Any] = None,
                       status: str = None) -> SessionInfo:
        """Not supported: the Olbrain API has no endpoint to change a session."""
        raise OlbrainError("update_session is not supported: the Olbrain API has no endpoint to change a session")

    def delete_session(self, session_id: str) -> Dict[str, Any]:
        """Not supported: the Olbrain API has no endpoint to delete a session."""
        raise OlbrainError("delete_session is not supported: the Olbrain API has no endpoint to delete a session")

    def get_session_stats(self, session_id: str) -> Dict[str, Any]:
        """
        Session statistics: message_count, token_usage, cost, created_at and last_message_at.
        """
        return self._get(self._session_url(session_id), "get session stats")

    def get_messages(self, session_id: str, limit: int = 20, offset: int = 0) -> Dict[str, Any]:
        """
        Message history, oldest first: {"messages": [...], "limit", "offset"} (limit at most 200).
        """
        return self._get(f"{self._session_url(session_id)}/messages", "get messages",
                         params={'limit': limit, 'offset': offset})

    # -------------------------------------------------------------------------
    # Person records: your users' rows in the agent's per-person tables
    # -------------------------------------------------------------------------

    def set_person_record(self, user_id: str, table: str, values: Dict[str, Any]) -> Dict[str, Any]:
        """
        Create or update your user's row in one of the agent's per-person tables,
        so the agent already knows it when that user chats (signed in with the
        same ``sub`` as ``user_id``). Fields not sent are kept; an empty string
        or None clears one. ``table`` is the table's name as a slug (``"profiles"``).

        Returns {"created", "entry_id", "values", "created_at", "updated_at"}.
        """
        response = self._person_request("PUT", table, "", {"user_id": user_id, "values": values},
                                        "set person record")
        self._handle_response_errors(response, "set person record")
        return response.json()

    def get_person_record(self, user_id: str, table: str) -> List[Dict[str, Any]]:
        """
        Your user's rows in one of the agent's per-person tables, oldest first
        (usually one). An empty list when the table has no row for them yet.
        """
        response = self._person_request("POST", table, "/read", {"user_id": user_id}, "get person record")
        if response.status_code == 404 and self._error_code(response) == "person_not_found":
            return []
        self._handle_response_errors(response, "get person record")
        return response.json()["entries"]

    def _person_request(self, method: str, table: str, suffix: str, body: Dict[str, Any],
                        operation: str) -> requests.Response:
        # The user id goes in the body, never the URL, so it stays out of request logs.
        url = (f"{self.agent_url}/api/agents/{quote(self.agent_id, safe='')}"
               f"/tables/{quote(table, safe='')}/person{suffix}")
        try:
            return requests.request(method, url, json=body, timeout=30,
                                    headers={'Authorization': f'Bearer {self.api_key}'})
        except requests.exceptions.RequestException as e:
            raise NetworkError(f"Network error ({operation}): {e}")

    @staticmethod
    def _error_code(response: requests.Response) -> Optional[str]:
        try:
            return response.json()['error']['code']
        except (ValueError, KeyError, TypeError):
            return None

    # -------------------------------------------------------------------------
    # Helper Methods
    # -------------------------------------------------------------------------

    def _post_chat(self, payload, timeout, user_token, idempotency_key, operation) -> requests.Response:
        """
        One chat message, resent on a timeout, a connection error, a 502/503/504 or a
        409 message_in_progress. The API answers a resend from the first reply, so a
        resend is never answered or charged twice. Within a conversation it matches the
        resend by session_id; a message without one (a new conversation) gets an
        Idempotency-Key, the same on every resend. A key is not added otherwise: a
        request with a key is matched by that key alone, which would stop the API
        catching a resend made by a new call.
        """
        key = idempotency_key or (None if payload.get('session_id') else uuid.uuid4().hex)
        headers = {
            'Authorization': f'Bearer {self.api_key}',
            'Content-Type': 'application/json',
            **({'X-Agent-ID': self.agent_id} if self.agent_id else {}),
            **({'X-Olbrain-User-Token': user_token} if user_token else {}),
            **({'Idempotency-Key': key} if key else {}),
        }
        for attempt in range(self.max_retries + 1):
            last = attempt == self.max_retries
            try:
                response = requests.post(self._chat_url(), headers=headers, json=payload, timeout=timeout)
            except (requests.exceptions.Timeout, requests.exceptions.ConnectionError):
                if last:
                    raise
                time.sleep(2 ** attempt)
                continue
            try:
                code = response.json().get('error', {}).get('code')
            except (ValueError, AttributeError):
                code = None
            in_progress = response.status_code == 409 and code == 'message_in_progress'
            if not last and (response.status_code in (502, 503, 504) or in_progress):
                time.sleep(5 if in_progress else 2 ** attempt)
                continue
            self._handle_response_errors(response, operation)
            return response

    def _chat_url(self) -> str:
        return f"{self.agent_url}/api/agents/webhook/{quote(self.agent_id, safe='')}"

    def _session_url(self, session_id: str) -> str:
        return f"{self.agent_url}/api/agents/{quote(self.agent_id, safe='')}/sessions/{quote(session_id, safe='')}"

    def _get(self, url: str, operation: str, params: Dict[str, Any] = None) -> Dict[str, Any]:
        try:
            response = requests.get(url, headers={'Authorization': f'Bearer {self.api_key}'},
                                    params=params, timeout=30)
        except requests.exceptions.RequestException as e:
            raise NetworkError(f"Network error ({operation}): {e}")
        self._handle_response_errors(response, operation)
        return response.json()

    def _handle_response_errors(self, response: requests.Response, operation: str):
        """Handle HTTP response errors and raise appropriate exceptions."""
        if response.status_code == 200:
            return

        if response.status_code == 401:
            # The API's own words: a bad user token is a 401 too, not a bad key.
            try:
                message = response.json()['error']['message']
            except (ValueError, KeyError, TypeError):
                message = "Invalid API key"
            raise AuthenticationError(message)

        if response.status_code == 404:
            # Better error message with proper error handling
            try:
                error_detail = response.json().get('detail', response.text)
                if isinstance(error_detail, str) and 'session' in error_detail.lower():
                    raise SessionNotFoundError(f"Session not found: {error_detail}")
                else:
                    raise OlbrainError(f"Endpoint not found (404): {error_detail}")
            except (ValueError, KeyError):
                # JSON parsing failed - use raw text
                raise OlbrainError(f"Endpoint not found (404) during {operation}")
            except AttributeError as attr_err:
                # This indicates a logic error, not a parsing issue
                logger.error(f"Unexpected AttributeError in error handling: {attr_err}")
                raise OlbrainError(f"Endpoint not found (404) during {operation}")

        if response.status_code == 429:
            try:
                data = response.json()
                retry_after = data.get('detail', {}).get('retry_after')
                raise RateLimitError(
                    f"Rate limit exceeded",
                    retry_after=retry_after
                )
            except (ValueError, KeyError):
                raise RateLimitError("Rate limit exceeded")
            except AttributeError as attr_err:
                logger.error(f"Unexpected AttributeError in rate limit handling: {attr_err}")
                raise RateLimitError("Rate limit exceeded")

        # Generic error
        try:
            error_detail = response.json().get('detail', response.text)
        except ValueError:
            # JSON parsing failed
            error_detail = response.text
        except AttributeError as attr_err:
            # Logic error - log it
            logger.error(f"Unexpected AttributeError getting error detail: {attr_err}")
            error_detail = response.text

        raise OlbrainError(
            f"Failed to {operation}: {response.status_code} - {error_detail}"
        )