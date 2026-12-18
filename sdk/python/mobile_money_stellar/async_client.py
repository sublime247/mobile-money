"""
Asynchronous Python client for Mobile Money Bridge API (asyncio / httpx).
"""

import asyncio
import email.utils
from datetime import datetime, timezone
from typing import Any, Dict, Optional, Union

from .exceptions import (
    ApiError,
    AuthenticationError,
    BridgeError,
    NotFoundError,
    RateLimitError,
    ValidationError,
)

# Methods that are safe to retry automatically. POST is excluded because it
# mutates state; callers that need POST retries must supply an idempotency key.
IDEMPOTENT_METHODS = frozenset({"GET", "PUT", "DELETE", "HEAD", "OPTIONS"})
RETRYABLE_STATUS_CODES = frozenset({429, 503})
from .models import (
    AuthRequest,
    AuthResponse,
    CustomerRequest,
    CustomerResponse,
    DepositRequest,
    DepositResponse,
    QuoteRequest,
    QuoteResponse,
    TransactionStatusResponse,
)


class AsyncStellarBridgeClient:
    """
    Asynchronous client for interacting with the Stellar Mobile Money Bridge API.
    """

    def __init__(
        self,
        base_url: str,
        jwt_token: Optional[str] = None,
        timeout: float = 15.0,
        headers: Optional[Dict[str, str]] = None,
        max_retries: int = 3,
        retry_base_delay: float = 0.2,
        retry_max_delay: float = 5.0,
    ):
        if not base_url:
            raise ValidationError("base_url is required")
        self.base_url = base_url.rstrip("/")
        self.jwt_token = jwt_token
        self.timeout = timeout
        self.headers = headers or {}
        self._custom_transport = None
        self.max_retries = max(0, int(max_retries))
        self.retry_base_delay = max(0.0, retry_base_delay)
        self.retry_max_delay = max(0.0, retry_max_delay)
        # Persistent httpx client, created by __aenter__ or lazily on first use.
        self._client: Any = None

    async def __aenter__(self) -> "AsyncStellarBridgeClient":
        if self._client is None:
            try:
                import httpx

                self._client = httpx.AsyncClient(timeout=self.timeout)
            except ImportError:
                # httpx is optional; the sync fallback handles requests instead.
                self._client = None
        return self

    async def __aexit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        await self.aclose()
        return None

    async def aclose(self) -> None:
        """Close the underlying httpx.AsyncClient, if one is open."""
        client = self._client
        self._client = None
        if client is not None:
            await client.aclose()

    def set_jwt_token(self, token: str) -> None:
        self.jwt_token = token

    def get_jwt_token(self) -> Optional[str]:
        return self.jwt_token

    def _get_headers(self) -> Dict[str, str]:
        req_headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            **self.headers,
        }
        if self.jwt_token:
            req_headers["Authorization"] = f"Bearer {self.jwt_token}"
        return req_headers

    @staticmethod
    def _response_request_id(resp: Any) -> Optional[str]:
        headers = getattr(resp, "headers", None) or {}
        return headers.get("x-request-id") or headers.get("x-correlation-id")

    @staticmethod
    def _retry_after_seconds(resp: Any) -> Optional[float]:
        """Parse Retry-After as delay-seconds or an HTTP-date; None if absent."""
        headers = getattr(resp, "headers", None) or {}
        raw = headers.get("retry-after")
        if raw is None:
            return None
        try:
            return max(0.0, float(raw))
        except (TypeError, ValueError):
            pass
        try:
            parsed = email.utils.parsedate_to_datetime(str(raw))
        except (TypeError, ValueError, OverflowError):
            return None
        if parsed is None:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return max(0.0, (parsed - datetime.now(timezone.utc)).total_seconds())

    def _raise_for_status(self, resp: Any, request_id: Optional[str]) -> None:
        status = resp.status_code
        message = getattr(resp, "text", "") or f"HTTP {status}"
        if status == 400:
            raise ValidationError(message, request_id=request_id)
        if status == 401:
            raise AuthenticationError(message, request_id=request_id)
        if status == 404:
            raise NotFoundError(message, request_id=request_id)
        if status == 429:
            raise RateLimitError(
                message,
                request_id=request_id,
                retry_after=self._retry_after_seconds(resp),
            )
        raise ApiError(message, status_code=status, request_id=request_id)

    async def _request_via_sync_client(
        self,
        method: str,
        path: str,
        params: Optional[Dict[str, Any]],
        data: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        # Fallback for environments where httpx is not installed.
        from .client import StellarBridgeClient

        sync_client = StellarBridgeClient(
            base_url=self.base_url,
            jwt_token=self.jwt_token,
            timeout=self.timeout,
            headers=self.headers,
        )
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(
            None, sync_client._request, method, path, params, data
        )

    async def _request(
        self,
        method: str,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        if self._custom_transport:
            if asyncio.iscoroutinefunction(self._custom_transport):
                return await self._custom_transport(method, path, params, data)
            return self._custom_transport(method, path, params, data)

        try:
            import httpx
        except ImportError:
            return await self._request_via_sync_client(method, path, params, data)

        # When used as `async with`, __aenter__ owns a persistent client that
        # __aexit__ closes. Outside a context manager, create and close a
        # short-lived client per request so no resources leak.
        client = self._client
        owns_client = client is None
        if owns_client:
            client = httpx.AsyncClient(timeout=self.timeout)

        url = f"{self.base_url}{path}"
        retryable = method.upper() in IDEMPOTENT_METHODS
        attempt = 0
        backoff = self.retry_base_delay

        try:
            while True:
                try:
                    resp = await client.request(
                        method=method,
                        url=url,
                        params=params,
                        json=data,
                        headers=self._get_headers(),
                    )
                except httpx.TransportError as exc:
                    if retryable and attempt < self.max_retries:
                        await asyncio.sleep(min(backoff, self.retry_max_delay))
                        attempt += 1
                        backoff *= 2
                        continue
                    raise ApiError(
                        f"Network request failed: {exc}",
                        code="NETWORK_ERROR",
                    ) from exc

                request_id = self._response_request_id(resp)
                if (
                    retryable
                    and resp.status_code in RETRYABLE_STATUS_CODES
                    and attempt < self.max_retries
                ):
                    retry_after = self._retry_after_seconds(resp)
                    wait = (
                        retry_after
                        if retry_after is not None
                        else min(backoff, self.retry_max_delay)
                    )
                    await asyncio.sleep(wait)
                    attempt += 1
                    backoff *= 2
                    continue

                if resp.status_code >= 400:
                    self._raise_for_status(resp, request_id)
                return resp.json()
        finally:
            if owns_client:
                await client.aclose()

    async def auth(
        self,
        account_or_request: Union[str, AuthRequest, Dict[str, Any]],
        home_domain: Optional[str] = None,
        signed_transaction_xdr: Optional[str] = None,
    ) -> AuthResponse:
        """SEP-10 Authentication flow."""
        if isinstance(account_or_request, str):
            req = AuthRequest(
                account=account_or_request,
                home_domain=home_domain,
                signed_transaction_xdr=signed_transaction_xdr,
            )
        elif isinstance(account_or_request, dict):
            req = AuthRequest(**account_or_request)
        else:
            req = account_or_request

        if not req.account:
            raise ValidationError("account is required for auth")

        if req.signed_transaction_xdr:
            res = await self._request(
                "POST",
                "/sep10/auth",
                data={"transaction": req.signed_transaction_xdr},
            )
            token = res.get("token")
            if token:
                self.jwt_token = token
            return AuthResponse(token=token)
        else:
            res = await self._request(
                "GET",
                "/sep10/auth",
                params={"account": req.account, "home_domain": req.home_domain},
            )
            return AuthResponse(
                challenge_xdr=res.get("transaction"),
                network_passphrase=res.get("network_passphrase"),
            )

    async def create_customer(
        self, params: Union[CustomerRequest, Dict[str, Any]]
    ) -> CustomerResponse:
        """SEP-12 KYC customer creation."""
        req = params if isinstance(params, CustomerRequest) else CustomerRequest(**params)
        if not req.account:
            raise ValidationError("account is required to create a customer")

        res = await self._request(
            "PUT",
            "/sep12/customer",
            data={
                "account": req.account,
                "first_name": req.first_name,
                "last_name": req.last_name,
                "email_address": req.email_address,
                "mobile_number": req.mobile_number,
                "type": req.customer_type,
            },
        )
        return CustomerResponse(
            id=res.get("id", ""),
            status=res.get("status", "ACCEPTED"),
            fields=res.get("fields"),
            message=res.get("message"),
        )

    async def get_quote(
        self, params: Union[QuoteRequest, Dict[str, Any]]
    ) -> QuoteResponse:
        """SEP-38 Currency conversion price quote."""
        req = params if isinstance(params, QuoteRequest) else QuoteRequest(**params)
        if not req.sell_asset or not req.buy_asset:
            raise ValidationError("sell_asset and buy_asset are required")

        res = await self._request(
            "POST",
            "/sep38/quote",
            data={
                "sell_asset": req.sell_asset,
                "buy_asset": req.buy_asset,
                "sell_amount": req.sell_amount,
                "buy_amount": req.buy_amount,
                "context": req.context,
                "expire_after": req.expire_after,
            },
        )
        return QuoteResponse(
            id=res.get("id", ""),
            price=str(res.get("price", "0")),
            total_price=str(res.get("total_price", res.get("price", "0"))),
            sell_asset=res.get("sell_asset", req.sell_asset),
            sell_amount=str(res.get("sell_amount", req.sell_amount or "0")),
            buy_asset=res.get("buy_asset", req.buy_asset),
            buy_amount=str(res.get("buy_amount", req.buy_amount or "0")),
            expires_at=res.get("expires_at", ""),
            fee=res.get("fee"),
        )

    async def initiate_deposit(
        self, params: Union[DepositRequest, Dict[str, Any]]
    ) -> DepositResponse:
        """SEP-24 Interactive Deposit initiation."""
        req = params if isinstance(params, DepositRequest) else DepositRequest(**params)
        if not req.asset_code or not req.account:
            raise ValidationError("asset_code and account are required")

        res = await self._request(
            "POST",
            "/sep24/transactions/deposit/interactive",
            data={
                "asset_code": req.asset_code,
                "account": req.account,
                "amount": req.amount,
                "phone_number": req.phone_number,
                "provider": req.provider,
                "client_domain": req.client_domain,
            },
        )
        return DepositResponse(
            url=res.get("url", ""),
            id=res.get("id", ""),
            status=res.get("status", "pending_user_transfer_start"),
            type=res.get("type", "interactive_customer_info_needed"),
        )

    async def get_transaction_status(
        self, transaction_id: str
    ) -> TransactionStatusResponse:
        """SEP-24 Query transaction state."""
        if not transaction_id:
            raise ValidationError("transaction_id is required")

        res = await self._request(
            "GET", "/sep24/transaction", params={"id": transaction_id}
        )
        tx = res.get("transaction", res)
        return TransactionStatusResponse(
            id=tx.get("id", transaction_id),
            status=tx.get("status", "unknown"),
            amount_in=tx.get("amount_in"),
            amount_out=tx.get("amount_out"),
            amount_fee=tx.get("amount_fee"),
            started_at=tx.get("started_at"),
            completed_at=tx.get("completed_at"),
            message=tx.get("message"),
        )

    async def initiate_withdrawal(
        self, params: Union[DepositRequest, Dict[str, Any]]
    ) -> DepositResponse:
        """SEP-24 Interactive Withdrawal initiation."""
        req = params if isinstance(params, DepositRequest) else DepositRequest(**params)
        if not req.asset_code or not req.account:
            raise ValidationError("asset_code and account are required")

        res = await self._request(
            "POST",
            "/sep24/transactions/withdraw/interactive",
            data={
                "asset_code": req.asset_code,
                "account": req.account,
                "amount": req.amount,
                "phone_number": req.phone_number,
                "provider": req.provider,
                "client_domain": req.client_domain,
            },
        )
        return DepositResponse(
            url=res.get("url", ""),
            id=res.get("id", ""),
            status=res.get("status", "pending_user_transfer_start"),
            type=res.get("type", "interactive_customer_info_needed"),
        )
