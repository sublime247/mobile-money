"""
Unit tests for asynchronous AsyncStellarBridgeClient.
"""

import json
import unittest
from unittest.mock import patch

from mobile_money_stellar.async_client import AsyncStellarBridgeClient
from mobile_money_stellar.exceptions import (
    ApiError,
    RateLimitError,
    ValidationError,
)
from mobile_money_stellar.models import CustomerRequest, DepositRequest, QuoteRequest


class FakeResponse:
    def __init__(self, status_code, payload=None, headers=None):
        self.status_code = status_code
        self._payload = {} if payload is None else payload
        self.headers = {key.lower(): value for key, value in (headers or {}).items()}
        self.text = json.dumps(self._payload)

    def json(self):
        return self._payload


class FakeHttpClient:
    """Duck-typed stand-in for httpx.AsyncClient."""

    def __init__(self, handler):
        self._handler = handler
        self.calls = []
        self.closed = False

    async def request(self, **kwargs):
        self.calls.append(kwargs)
        return self._handler(len(self.calls), kwargs)

    async def aclose(self):
        self.closed = True


class TestAsyncStellarBridgeClient(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")

    async def test_init_validation(self):
        with self.assertRaises(ValidationError):
            AsyncStellarBridgeClient(base_url="")

    async def test_async_mock_operations(self):
        mock_data = {
            "/sep10/auth": {
                "GET": {"transaction": "AAAAAgAAAABmockChallenge...", "network_passphrase": "Test Network"},
                "POST": {"token": "jwt-token-async"},
            },
            "/sep12/customer": {
                "PUT": {"id": "cust-async-123", "status": "ACCEPTED"},
            },
            "/sep38/quote": {
                "POST": {
                    "id": "quote-async-456",
                    "price": "600.0",
                    "sell_asset": "iso4217:XAF",
                    "sell_amount": "60250",
                    "buy_asset": "stellar:USDC:GBBD47IF...",
                    "buy_amount": "100.0",
                    "expires_at": "2026-10-01T12:00:00Z",
                },
            },
            "/sep24/transactions/deposit/interactive": {
                "POST": {
                    "url": "https://bridge.stellarwave.io/sep24/flow?token=deposit-async",
                    "id": "tx-async-101",
                    "status": "pending_user_transfer_start",
                },
            },
            "/sep24/transaction": {
                "GET": {
                    "transaction": {
                        "id": "tx-async-101",
                        "status": "completed",
                        "amount_in": "60250",
                        "amount_out": "100.0",
                    }
                }
            },
        }

        async def mock_transport(method, path, params=None, data=None):
            route = mock_data.get(path, {})
            return route.get(method, {})

        self.client._custom_transport = mock_transport

        # Context manager test
        async with self.client as client:
            # 1. Auth step 1
            auth1 = await client.auth("GBBD47IF...")
            self.assertEqual(auth1.challenge_xdr, "AAAAAgAAAABmockChallenge...")

            # 2. Auth step 2
            auth2 = await client.auth("GBBD47IF...", signed_transaction_xdr="mock-sig")
            self.assertEqual(auth2.token, "jwt-token-async")

            # 3. Customer
            cust = await client.create_customer(CustomerRequest(account="GBBD47IF..."))
            self.assertEqual(cust.id, "cust-async-123")

            # 4. Quote
            quote = await client.get_quote(
                QuoteRequest(
                    sell_asset="iso4217:XAF",
                    buy_asset="stellar:USDC:GBBD47IF...",
                    sell_amount="60250",
                )
            )
            self.assertEqual(quote.id, "quote-async-456")

            # 5. Deposit
            dep = await client.initiate_deposit(
                DepositRequest(asset_code="USDC", account="GBBD47IF...")
            )
            self.assertEqual(dep.id, "tx-async-101")

            # 6. Status
            status = await client.get_transaction_status("tx-async-101")
            self.assertEqual(status.status, "completed")


class TestAsyncClientContextAndRetries(unittest.IsolatedAsyncioTestCase):
    async def test_context_manager_closes_the_underlying_client(self):
        client = AsyncStellarBridgeClient(base_url="https://api.example.test")
        fake = FakeHttpClient(lambda _attempt, _kwargs: FakeResponse(200, {}))
        client._client = fake

        async with client as entered:
            self.assertIs(entered, client)
            self.assertIs(client._client, fake)
            self.assertFalse(fake.closed)

        self.assertTrue(fake.closed)
        self.assertIsNone(client._client)

    async def test_retries_429_and_honors_retry_after(self):
        client = AsyncStellarBridgeClient(
            base_url="https://api.example.test", max_retries=2
        )
        responses = [
            FakeResponse(429, {"error": "slow down"}, {"Retry-After": "0"}),
            FakeResponse(429, {"error": "slow down"}, {"Retry-After": "0"}),
            FakeResponse(200, {"ok": True}),
        ]
        fake = FakeHttpClient(lambda attempt, _kwargs: responses[attempt - 1])
        client._client = fake

        slept = []

        async def fake_sleep(seconds):
            slept.append(seconds)

        with patch(
            "mobile_money_stellar.async_client.asyncio.sleep",
            side_effect=fake_sleep,
        ):
            result = await client._request("GET", "/retry")

        self.assertEqual(result, {"ok": True})
        self.assertEqual(len(fake.calls), 3)
        self.assertEqual(slept, [0.0, 0.0])

    async def test_retries_503_with_bounded_exponential_backoff(self):
        client = AsyncStellarBridgeClient(
            base_url="https://api.example.test",
            max_retries=2,
            retry_base_delay=0.5,
            retry_max_delay=1.0,
        )
        responses = [
            FakeResponse(503, {"error": "unavailable"}),
            FakeResponse(503, {"error": "unavailable"}),
            FakeResponse(200, {"ok": True}),
        ]
        fake = FakeHttpClient(lambda attempt, _kwargs: responses[attempt - 1])
        client._client = fake

        slept = []

        async def fake_sleep(seconds):
            slept.append(seconds)

        with patch(
            "mobile_money_stellar.async_client.asyncio.sleep",
            side_effect=fake_sleep,
        ):
            result = await client._request("GET", "/retry")

        self.assertEqual(result, {"ok": True})
        self.assertEqual(slept, [0.5, 1.0])

    async def test_does_not_retry_non_idempotent_post(self):
        client = AsyncStellarBridgeClient(
            base_url="https://api.example.test", max_retries=2
        )
        fake = FakeHttpClient(lambda _attempt, _kwargs: FakeResponse(503, {}))
        client._client = fake

        with self.assertRaises(ApiError) as raised:
            await client._request("POST", "/deposit", data={"amount": "1"})

        self.assertEqual(raised.exception.status_code, 503)
        self.assertEqual(len(fake.calls), 1)

    async def test_retries_network_errors_for_idempotent_calls(self):
        import httpx

        client = AsyncStellarBridgeClient(
            base_url="https://api.example.test",
            max_retries=2,
            retry_base_delay=0,
            retry_max_delay=0,
        )
        attempts = {"count": 0}

        def handler(_attempt, _kwargs):
            attempts["count"] += 1
            if attempts["count"] < 3:
                raise httpx.ConnectError("connection dropped")
            return FakeResponse(200, {"ok": True})

        client._client = FakeHttpClient(handler)

        result = await client._request("GET", "/retry")

        self.assertEqual(result, {"ok": True})
        self.assertEqual(attempts["count"], 3)

    async def test_network_error_after_retries_raises_api_error(self):
        import httpx

        client = AsyncStellarBridgeClient(
            base_url="https://api.example.test",
            max_retries=1,
            retry_base_delay=0,
            retry_max_delay=0,
        )

        def handler(_attempt, _kwargs):
            raise httpx.ConnectError("connection dropped")

        client._client = FakeHttpClient(handler)

        with self.assertRaises(ApiError) as raised:
            await client._request("GET", "/retry")

        self.assertEqual(raised.exception.code, "NETWORK_ERROR")

    async def test_rate_limit_error_carries_request_id_and_retry_after(self):
        client = AsyncStellarBridgeClient(
            base_url="https://api.example.test", max_retries=0
        )
        client._client = FakeHttpClient(
            lambda _attempt, _kwargs: FakeResponse(
                429,
                {"error": "too many requests"},
                {"x-request-id": "req-429", "Retry-After": "3"},
            )
        )

        with self.assertRaises(RateLimitError) as raised:
            await client._request("GET", "/limited")

        self.assertEqual(raised.exception.request_id, "req-429")
        self.assertEqual(raised.exception.retry_after, 3.0)
        self.assertEqual(raised.exception.status_code, 429)

    async def test_api_error_carries_request_id(self):
        client = AsyncStellarBridgeClient(
            base_url="https://api.example.test", max_retries=0
        )
        client._client = FakeHttpClient(
            lambda _attempt, _kwargs: FakeResponse(
                500,
                {"error": "boom"},
                {"x-request-id": "req-500"},
            )
        )

        with self.assertRaises(ApiError) as raised:
            await client._request("GET", "/broken")

        self.assertEqual(raised.exception.request_id, "req-500")
        self.assertEqual(raised.exception.status_code, 500)


if __name__ == "__main__":
    unittest.main()
