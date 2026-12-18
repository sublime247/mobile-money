package com.mobilemoney.sdk.auth

import okhttp3.Interceptor
import okhttp3.Response

/**
 * Attaches a SEP-10 bearer token to every outgoing request and, on a single
 * 401 response, refreshes the token once and retries the request with it.
 *
 * [tokenProvider] is called for the token to attach to each new request
 * (including the first attempt). [onUnauthorized] is called at most once per
 * request chain, to obtain a fresh token after the server rejects the
 * current one; its result both becomes the retried request's token and is
 * handed back to the caller so it can be cached for subsequent requests.
 *
 * Only ever retries once: a refreshed token that still gets a 401 is
 * returned to the caller as-is, rather than looping indefinitely against an
 * auth server that keeps rejecting the SDK's credentials.
 */
class AuthInterceptor(
    private val tokenProvider: () -> String,
    private val onUnauthorized: (() -> String)? = null,
) : Interceptor {

    constructor(authToken: String) : this({ authToken }, null)

    override fun intercept(chain: Interceptor.Chain): Response {
        val originalRequest = chain.request()
        val requestWithAuth = attachAuth(originalRequest, tokenProvider())
        val response = chain.proceed(requestWithAuth)

        if (response.code != 401 || onUnauthorized == null) {
            return response
        }

        response.close()
        val refreshedToken = onUnauthorized.invoke()
        val retriedRequest = attachAuth(originalRequest, refreshedToken)
        return chain.proceed(retriedRequest)
    }

    private fun attachAuth(
        request: okhttp3.Request,
        token: String,
    ): okhttp3.Request =
        request.newBuilder()
            .header("Authorization", "Bearer $token")
            .build()
}
