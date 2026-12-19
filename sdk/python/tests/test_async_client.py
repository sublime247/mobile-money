"""
Unit tests for asynchronous AsyncStellarBridgeClient.
"""

import unittest
from unittest.mock import AsyncMock, patch

from mobile_money_stellar.async_client import AsyncStellarBridgeClient
from mobile_money_stellar.exceptions import ApiError, RateLimitError, ValidationError
from mobile_money_stellar.models import CustomerRequest, DepositRequest, QuoteRequest


class _FakeResponse:
    """A minimal stand-in for an `httpx.Response`."""

    def __init__(self, status_code, json_data=None, headers=None, text=""):
        self.status_code = status_code
        self._json_data = json_data if json_data is not None else {}
        self.headers = headers or {}
        self.text = text

    def json(self):
        return self._json_data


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

    async def test_context_manager_closes_underlying_httpx_client(self):
        """`async with` should create one httpx.AsyncClient and close it on exit."""
        with patch("httpx.AsyncClient") as mock_ctor:
            mock_instance = AsyncMock()
            mock_instance.request = AsyncMock(
                return_value=_FakeResponse(200, json_data={"ok": True})
            )
            mock_ctor.return_value = mock_instance

            client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")
            async with client as c:
                self.assertIs(c._client, mock_instance)
                await c._request("GET", "/sep24/transaction", params={"id": "tx-1"})

            mock_instance.aclose.assert_awaited_once()
            self.assertIsNone(client._client)

    async def test_context_manager_reuses_one_client_across_calls(self):
        """Every request inside the `async with` block should go through the
        same persistent client, not a fresh one per call."""
        with patch("httpx.AsyncClient") as mock_ctor:
            mock_instance = AsyncMock()
            mock_instance.request = AsyncMock(
                return_value=_FakeResponse(200, json_data={"ok": True})
            )
            mock_ctor.return_value = mock_instance

            client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")
            async with client as c:
                await c._request("GET", "/a")
                await c._request("GET", "/b")

            mock_ctor.assert_called_once()
            self.assertEqual(mock_instance.request.await_count, 2)

    async def test_retries_429_on_idempotent_get_and_succeeds(self):
        with patch("httpx.AsyncClient") as mock_ctor:
            mock_instance = AsyncMock()
            mock_instance.request = AsyncMock(
                side_effect=[
                    _FakeResponse(429, headers={"Retry-After": "0"}),
                    _FakeResponse(200, json_data={"ok": True}),
                ]
            )
            mock_ctor.return_value = mock_instance

            client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")
            async with client as c:
                result = await c._request("GET", "/sep24/transaction")

            self.assertEqual(result, {"ok": True})
            self.assertEqual(mock_instance.request.await_count, 2)

    async def test_retries_503_and_raises_typed_api_error_after_exhausting_retries(self):
        with patch("httpx.AsyncClient") as mock_ctor:
            mock_instance = AsyncMock()
            mock_instance.request = AsyncMock(
                return_value=_FakeResponse(
                    503, headers={"Retry-After": "0", "X-Request-Id": "req-503"}, text="down"
                )
            )
            mock_ctor.return_value = mock_instance

            client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")
            async with client as c:
                with self.assertRaises(ApiError) as ctx:
                    await c._request("GET", "/sep24/transaction")

            self.assertEqual(ctx.exception.status_code, 503)
            self.assertEqual(ctx.exception.request_id, "req-503")
            self.assertEqual(mock_instance.request.await_count, 3)

    async def test_raises_typed_rate_limit_error_with_request_id_after_exhausting_retries(self):
        with patch("httpx.AsyncClient") as mock_ctor:
            mock_instance = AsyncMock()
            mock_instance.request = AsyncMock(
                return_value=_FakeResponse(
                    429,
                    headers={"Retry-After": "0", "X-Request-Id": "req-429"},
                    text="rate limited",
                )
            )
            mock_ctor.return_value = mock_instance

            client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")
            async with client as c:
                with self.assertRaises(RateLimitError) as ctx:
                    await c._request("GET", "/sep24/transaction")

            self.assertEqual(ctx.exception.request_id, "req-429")
            self.assertEqual(mock_instance.request.await_count, 3)

    async def test_does_not_retry_post_even_on_a_retryable_status(self):
        """POST is not idempotent at this API's layer, so a single 503 on a
        POST call should raise immediately without any retry attempt."""
        with patch("httpx.AsyncClient") as mock_ctor:
            mock_instance = AsyncMock()
            mock_instance.request = AsyncMock(
                return_value=_FakeResponse(503, text="down")
            )
            mock_ctor.return_value = mock_instance

            client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")
            async with client as c:
                with self.assertRaises(ApiError):
                    await c._request("POST", "/sep10/auth", data={"transaction": "x"})

            self.assertEqual(mock_instance.request.await_count, 1)

    async def test_without_context_manager_each_call_opens_and_closes_its_own_client(self):
        """Calling `_request` without `async with` keeps the old per-call
        client lifecycle (backward compatible) instead of persisting one."""
        with patch("httpx.AsyncClient") as mock_ctor:
            mock_instance = AsyncMock()
            mock_instance.request = AsyncMock(
                return_value=_FakeResponse(200, json_data={"ok": True})
            )
            mock_instance.__aenter__ = AsyncMock(return_value=mock_instance)
            mock_instance.__aexit__ = AsyncMock(return_value=False)
            mock_ctor.return_value = mock_instance

            client = AsyncStellarBridgeClient(base_url="https://api.bridge.stellarwave.io")
            self.assertIsNone(client._client)
            result = await client._request("GET", "/sep24/transaction")

            self.assertEqual(result, {"ok": True})
            self.assertIsNone(client._client)
            mock_instance.__aexit__.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
