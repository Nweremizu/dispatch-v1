# Gateway (NGINX)

The gateway provides a single public entrypoint for HTTP and WebSocket traffic.

## Files

- `nginx.conf`: main NGINX config (server block + routing)
- `upstream.conf`: upstream definitions for backend HTTP and WebSocket

## Routes

- `/health` is served directly by NGINX.
- `/ready`, `/metrics`, `/api`, `/telemetry` are proxied to the backend upstream.
- `/ws` is proxied as a WebSocket upgrade.

## Common pitfall: default.conf capturing localhost

The upstream image ships with `/etc/nginx/conf.d/default.conf` which uses `server_name localhost`.
If that file is included, requests to `http://localhost:3000/...` can hit the default static server and return 404.

This repo’s `nginx.conf` intentionally includes only `conf.d/upstream.conf` to avoid loading `default.conf`.
