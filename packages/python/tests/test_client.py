"""
Tests for AgentClient: it talks to the Olbrain API at webhook.olbrain.com.
"""

import pytest

from olbrain import AgentClient
from olbrain.exceptions import AuthenticationError, OlbrainError, SessionNotFoundError
from olbrain.streaming import MessageStream

DOOR = "https://webhook.olbrain.com"
CHAT = f"{DOOR}/api/agents/webhook/a1"
SESSION = f"{DOOR}/api/agents/a1/sessions/s1"


@pytest.fixture
def client():
    return AgentClient(agent_id="a1", api_key="ak_test")


class TestAgentClient:
    def test_defaults_to_the_olbrain_api(self, client):
        assert client.agent_url == DOOR

    def test_custom_url(self):
        client = AgentClient(agent_id="a1", api_key="ak_test", agent_url="https://custom.example/")
        assert client.agent_url == "https://custom.example"

    def test_env_url(self, monkeypatch):
        monkeypatch.setenv("OLBRAIN_AGENT_URL", "http://localhost:8080/")
        assert AgentClient(agent_id="a1", api_key="ak_test").agent_url == "http://localhost:8080"

    def test_argument_beats_env_url(self, monkeypatch):
        monkeypatch.setenv("OLBRAIN_AGENT_URL", "http://localhost:8080")
        client = AgentClient(agent_id="a1", api_key="ak_test", agent_url="https://custom.example")
        assert client.agent_url == "https://custom.example"

    def test_chat_goes_to_the_agent_webhook(self, client, requests_mock):
        requests_mock.post(CHAT, json={"session_id": "s1", "response": "Hi", "success": True})
        assert client.create_session(title="Hello") == "s1"
        client.send_and_wait("s1", "Hello again")
        assert [r.url for r in requests_mock.request_history] == [CHAT, CHAT]
        assert requests_mock.request_history[1].json()["session_id"] == "s1"
        assert requests_mock.request_history[1].headers["Authorization"] == "Bearer ak_test"

    def test_sends_a_signed_user_token_header_only_when_given(self, client, requests_mock):
        requests_mock.post(CHAT, json={"session_id": "s1", "response": "Hi", "success": True})
        client.create_session(user_token="t-create")
        client.send("s1", "Hi", user_token="t-send")
        client.send_and_wait("s1", "Hi", user_token="t-wait")
        client.send_and_wait("s1", "Hi")
        sent = [r.headers.get("X-Olbrain-User-Token") for r in requests_mock.request_history]
        assert sent == ["t-create", "t-send", "t-wait", None]
        assert all("user_token" not in r.json() for r in requests_mock.request_history)

    def test_a_refused_user_token_says_so_not_bad_key(self, client, requests_mock):
        requests_mock.post(CHAT, status_code=401, json={"error": {
            "code": "user_token_invalid", "message": "The user token isn't valid for this agent or has expired."}})
        with pytest.raises(AuthenticationError, match="user token"):
            client.send_and_wait("s1", "Hi", user_token="expired")

    def test_never_sends_a_session_mode(self, client, requests_mock):
        """The runtime refuses mode "production" with a 422; the Olbrain API always serves the published agent."""
        requests_mock.post(CHAT, json={"session_id": "s1", "response": "Hi", "success": True})
        client.create_session(title="Hello")
        client.send("s1", "Hi")
        assert all("mode" not in r.json() for r in requests_mock.request_history)

    def test_reads_a_session_its_stats_and_messages(self, client, requests_mock):
        requests_mock.get(SESSION, json={"session_id": "s1", "message_count": 2,
                                         "token_usage": {"total_tokens": 12}})
        requests_mock.get(f"{SESSION}/messages", json={"messages": [{"role": "user", "content": "Hi"}]})
        assert client.get_session("s1").session_id == "s1"
        assert client.get_session_stats("s1")["message_count"] == 2
        assert client.get_messages("s1", limit=5, offset=2)["messages"][0]["content"] == "Hi"
        assert requests_mock.request_history[2].qs == {"limit": ["5"], "offset": ["2"]}

    def test_an_unknown_session_is_not_found(self, client, requests_mock):
        requests_mock.get(SESSION, status_code=404, json={"error": {"code": "session_not_found"}})
        with pytest.raises(SessionNotFoundError):
            client.get_session("s1")

    def test_no_api_to_change_or_delete_a_session(self, client, requests_mock):
        with pytest.raises(OlbrainError, match="not supported"):
            client.update_session("s1", title="x")
        with pytest.raises(OlbrainError, match="not supported"):
            client.delete_session("s1")
        assert requests_mock.call_count == 0

    def test_sets_a_person_record_with_the_user_id_in_the_body(self, client, requests_mock):
        url = f"{DOOR}/api/agents/a1/tables/profiles/person"
        requests_mock.put(url, json={"created": True, "entry_id": "e1", "values": {"name": "Asha"}})
        assert client.set_person_record("u-42", "profiles", {"name": "Asha"})["created"] is True
        sent = requests_mock.request_history[0]
        assert sent.json() == {"user_id": "u-42", "values": {"name": "Asha"}}
        assert sent.headers["Authorization"] == "Bearer ak_test"
        assert "u-42" not in sent.url

    def test_reads_a_person_record_and_none_yet_is_empty(self, client, requests_mock):
        url = f"{DOOR}/api/agents/a1/tables/profiles/person/read"
        requests_mock.post(url, json={"entries": [{"entry_id": "e1", "values": {"name": "Asha"}}]})
        assert client.get_person_record("u-42", "profiles")[0]["values"] == {"name": "Asha"}
        assert requests_mock.request_history[0].json() == {"user_id": "u-42"}
        requests_mock.post(url, status_code=404, json={"error": {"code": "person_not_found", "message": "x"}})
        assert client.get_person_record("u-42", "profiles") == []

    def test_a_refused_person_record_raises(self, client, requests_mock):
        url = f"{DOOR}/api/agents/a1/tables/orders/person"
        requests_mock.put(url, status_code=409, json={"error": {"code": "not_a_person_table", "message": "x"}})
        with pytest.raises(OlbrainError, match="409"):
            client.set_person_record("u-42", "orders", {"a": 1})
        requests_mock.post(f"{url}/read", status_code=404, json={"error": {"code": "table_not_found", "message": "x"}})
        with pytest.raises(OlbrainError, match="404"):
            client.get_person_record("u-42", "orders")

    @pytest.mark.parametrize("key", ["ak_test123456", "sk_live_test123456", "org_live_test123456",
                                     "sk_test123456", "org_test123456"])
    def test_api_key_prefixes_accepted(self, key):
        assert AgentClient(agent_id="a1", api_key=key).api_key == key

    @pytest.mark.parametrize("key", ["invalid_key123", "", None])
    def test_bad_api_keys_rejected(self, key):
        with pytest.raises(ValueError, match="Invalid API key"):
            AgentClient(agent_id="a1", api_key=key)


class TestMessageStream:
    """listen() polls the session's messages: there is no stream route for chat sessions."""

    def test_delivers_only_new_messages_once(self, requests_mock):
        got = []
        stream = MessageStream(agent_url=DOOR, api_key="ak_test", session_id="s1", on_message=got.append,
                               agent_id="a1")
        url = f"{SESSION}/messages"
        requests_mock.get(url, [{"json": {"messages": [{"message_id": "m1", "role": "user", "content": "old"}]}},
                                {"json": {"messages": [{"message_id": "m2", "role": "assistant", "content": "hi"}]}},
                                {"json": {"messages": [{"message_id": "m2", "role": "assistant", "content": "hi"}]}}])
        stream._poll(deliver=False)
        stream._poll(deliver=True)
        stream._poll(deliver=True)
        assert [m["content"] for m in got] == ["hi"]
        assert [r.qs["offset"] for r in requests_mock.request_history] == [["0"], ["1"], ["2"]]
        assert requests_mock.request_history[0].headers["Authorization"] == "Bearer ak_test"

    def test_a_refused_read_raises(self, requests_mock):
        stream = MessageStream(agent_url=DOOR, api_key="ak_test", session_id="s1", on_message=print, agent_id="a1")
        requests_mock.get(f"{SESSION}/messages", status_code=401)
        with pytest.raises(OlbrainError, match="HTTP 401"):
            stream._poll(deliver=True)


class TestResends:
    """A resend is answered from the first reply, so the SDK resends a chat message that may not have arrived."""

    @pytest.fixture(autouse=True)
    def no_sleep(self, monkeypatch):
        monkeypatch.setattr("olbrain.client.time.sleep", lambda s: None)

    def test_resends_after_a_502_under_the_message_s_own_key_inside_a_conversation(self, client, requests_mock):
        requests_mock.post(CHAT, [{"status_code": 502, "json": {"error": {"code": "upstream_error"}}},
                                  {"json": {"session_id": "s1", "response": "Hi"}}])
        assert client.send_and_wait("s1", "Hello").text == "Hi"
        first, second = requests_mock.request_history
        assert first.json() == second.json()
        assert len(first.headers["Idempotency-Key"]) >= 16
        assert second.headers["Idempotency-Key"] == first.headers["Idempotency-Key"]

    def test_the_same_words_sent_twice_are_two_messages(self, client, requests_mock):
        # "yes" to two questions in a row: each call is its own message, never a replay of the first
        requests_mock.post(CHAT, json={"session_id": "s1", "response": "ok"})
        client.send_and_wait("s1", "yes")
        client.send_and_wait("s1", "yes")
        first, second = requests_mock.request_history
        assert first.headers["Idempotency-Key"] != second.headers["Idempotency-Key"]

    def test_resends_after_a_timeout_and_message_in_progress_but_not_agent_archived(self, client, requests_mock):
        import requests
        requests_mock.post(CHAT, [{"exc": requests.exceptions.ReadTimeout},
                                  {"status_code": 409, "json": {"error": {"code": "message_in_progress"}}},
                                  {"json": {"session_id": "s1", "response": "Hi"}}])
        assert client.send_and_wait("s1", "Hello").text == "Hi"
        assert requests_mock.call_count == 3

        requests_mock.reset_mock()
        requests_mock.post(CHAT, status_code=409, json={"error": {"code": "agent_archived"}})
        with pytest.raises(OlbrainError):
            client.send_and_wait("s1", "Hello")
        assert requests_mock.call_count == 1

    def test_gives_up_after_max_retries(self, client, requests_mock):
        requests_mock.post(CHAT, status_code=503, json={"error": {"code": "billing_unavailable"}})
        with pytest.raises(OlbrainError):
            client.send_and_wait("s1", "Hello")
        assert requests_mock.call_count == 3

    def test_never_resends_with_max_retries_0_nor_a_request_error(self, client, requests_mock):
        requests_mock.post(CHAT, status_code=502, json={})
        with pytest.raises(OlbrainError):
            AgentClient(agent_id="a1", api_key="ak_test", max_retries=0).send_and_wait("s1", "Hello")
        requests_mock.post(CHAT, status_code=422, json={"error": {"code": "idempotency_key_reused"}})
        with pytest.raises(OlbrainError):
            client.send_and_wait("s1", "Hello")
        assert requests_mock.call_count == 2

    def test_a_new_conversation_carries_one_key_the_same_on_every_resend(self, client, requests_mock):
        import requests
        requests_mock.post(CHAT, [{"exc": requests.exceptions.ConnectionError},
                                  {"json": {"session_id": "s9", "response": "Hi"}}])
        assert client.send_and_wait(None, "Hello").session_id == "s9"
        first, second = requests_mock.request_history
        assert len(first.headers["Idempotency-Key"]) >= 16
        assert second.headers["Idempotency-Key"] == first.headers["Idempotency-Key"]

    def test_create_session_and_your_own_key(self, client, requests_mock):
        requests_mock.post(CHAT, json={"session_id": "s1", "response": "Hi"})
        client.create_session(title="Hi")
        client.send("s1", "Hello", idempotency_key="msg-42")
        assert requests_mock.request_history[0].headers.get("Idempotency-Key")
        assert requests_mock.request_history[1].headers["Idempotency-Key"] == "msg-42"
