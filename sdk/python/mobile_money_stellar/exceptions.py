"""
Custom exceptions for mobile_money_stellar Python SDK.
"""

from typing import Any, Optional


class BridgeError(Exception):
    """Base exception for all Bridge API operations."""

    def __init__(
        self,
        message: str,
        status_code: Optional[int] = None,
        code: Optional[str] = None,
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
    ):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code
        self.details = details
        # X-Request-ID / X-Correlation-ID returned by the API, when present.
        self.request_id = request_id

    def __str__(self) -> str:
        if self.status_code:
            return f"[{self.status_code}] {self.message}"
        return self.message


class ValidationError(BridgeError):
    """Raised when client-side parameter validation fails."""

    def __init__(
        self,
        message: str,
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
    ):
        super().__init__(
            message,
            status_code=400,
            code="VALIDATION_ERROR",
            details=details,
            request_id=request_id,
        )


class AuthenticationError(BridgeError):
    """Raised when authentication credentials or token are invalid."""

    def __init__(
        self,
        message: str,
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
    ):
        super().__init__(
            message,
            status_code=401,
            code="AUTHENTICATION_FAILED",
            details=details,
            request_id=request_id,
        )


class NotFoundError(BridgeError):
    """Raised when a requested resource does not exist."""

    def __init__(
        self,
        message: str,
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
    ):
        super().__init__(
            message,
            status_code=404,
            code="NOT_FOUND",
            details=details,
            request_id=request_id,
        )


class RateLimitError(BridgeError):
    """Raised when the API responds with HTTP 429 (Too Many Requests)."""

    def __init__(
        self,
        message: str,
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
        retry_after: Optional[float] = None,
    ):
        super().__init__(
            message,
            status_code=429,
            code="RATE_LIMITED",
            details=details,
            request_id=request_id,
        )
        # Seconds the caller should wait before retrying, from Retry-After.
        self.retry_after = retry_after


class ApiError(BridgeError):
    """Raised for API/transport failures without a more specific type."""

    def __init__(
        self,
        message: str,
        status_code: Optional[int] = None,
        code: str = "API_ERROR",
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
    ):
        super().__init__(
            message,
            status_code=status_code,
            code=code,
            details=details,
            request_id=request_id,
        )
