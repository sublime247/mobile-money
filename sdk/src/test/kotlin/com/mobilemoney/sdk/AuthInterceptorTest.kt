package com.mobilemoney.sdk

import com.mobilemoney.sdk.auth.AuthInterceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import kotlin.test.Test
import kotlin.test.assertEquals

class AuthInterceptorTest {
    @Test
    fun `attaches the current token to the first request`() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(200).setBody("{\"status\":\"ok\"}"))
        server.start()

        val client = OkHttpClient.Builder()
            .addInterceptor(AuthInterceptor({ "initial-token" }, null))
            .build()

        val request = Request.Builder().url(server.url("/test")).build()
        val response = client.newCall(request).execute()

        assertEquals(200, response.code)
        val recorded = server.takeRequest()
        assertEquals("Bearer initial-token", recorded.getHeader("Authorization"))

        server.shutdown()
    }

    @Test
    fun `refreshes the token once and retries after a 401, returning the retried response`() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(401))
        server.enqueue(MockResponse().setResponseCode(200).setBody("{\"status\":\"ok\"}"))
        server.start()

        val client = OkHttpClient.Builder()
            .addInterceptor(
                AuthInterceptor(
                    tokenProvider = { "stale-token" },
                    onUnauthorized = { "refreshed-token" },
                )
            )
            .build()

        val request = Request.Builder().url(server.url("/test")).build()
        val response = client.newCall(request).execute()

        assertEquals(200, response.code)
        assertEquals(2, server.requestCount)

        val firstAttempt = server.takeRequest()
        assertEquals("Bearer stale-token", firstAttempt.getHeader("Authorization"))

        val retriedAttempt = server.takeRequest()
        assertEquals("Bearer refreshed-token", retriedAttempt.getHeader("Authorization"))

        server.shutdown()
    }

    @Test
    fun `does not retry more than once when the refreshed token is still rejected`() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(401))
        server.enqueue(MockResponse().setResponseCode(401))
        server.start()

        var refreshCallCount = 0
        val client = OkHttpClient.Builder()
            .addInterceptor(
                AuthInterceptor(
                    tokenProvider = { "stale-token" },
                    onUnauthorized = {
                        refreshCallCount += 1
                        "still-bad-token"
                    },
                )
            )
            .build()

        val request = Request.Builder().url(server.url("/test")).build()
        val response = client.newCall(request).execute()

        // Exactly one refresh attempt, not an infinite loop: two requests hit
        // the server (original + single retry), and the final 401 is
        // returned to the caller rather than retried again.
        assertEquals(401, response.code)
        assertEquals(2, server.requestCount)
        assertEquals(1, refreshCallCount)

        server.shutdown()
    }

    @Test
    fun `does not attempt a refresh when no onUnauthorized callback is configured`() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(401))
        server.start()

        val client = OkHttpClient.Builder()
            .addInterceptor(AuthInterceptor("fixed-token"))
            .build()

        val request = Request.Builder().url(server.url("/test")).build()
        val response = client.newCall(request).execute()

        assertEquals(401, response.code)
        assertEquals(1, server.requestCount)

        server.shutdown()
    }

    @Test
    fun `a successful first response is returned without calling onUnauthorized`() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(200).setBody("{\"status\":\"ok\"}"))
        server.start()

        var refreshCallCount = 0
        val client = OkHttpClient.Builder()
            .addInterceptor(
                AuthInterceptor(
                    tokenProvider = { "valid-token" },
                    onUnauthorized = {
                        refreshCallCount += 1
                        "unused-token"
                    },
                )
            )
            .build()

        val request = Request.Builder().url(server.url("/test")).build()
        val response = client.newCall(request).execute()

        assertEquals(200, response.code)
        assertEquals(1, server.requestCount)
        assertEquals(0, refreshCallCount)

        server.shutdown()
    }
}
