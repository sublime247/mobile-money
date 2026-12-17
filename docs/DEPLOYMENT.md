# Deployment

## Reverse proxy requirements for Server-Sent Events

`/api/transactions/:id/events` is a long-lived SSE stream. Any reverse proxy in
front of the app must:

- disable response buffering (`proxy_buffering off;`), otherwise events reach the
  client late or in batches;
- use HTTP/1.1 upstream with an empty `Connection` header;
- set an idle read timeout long enough for quiet streams (`proxy_read_timeout 1h;`).

The bundled `nginx.conf` does this, turns off `server_tokens`, and restricts TLS
to 1.2 and 1.3.
