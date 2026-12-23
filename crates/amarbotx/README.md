# Amarbotx Worker

This Worker will hold Amarbot's conversation history and memory, so they
outlive a daemon restart and follow the user across devices. For now it only
exposes a health check; history and memory routes and their storage come next.

## Routes

- `GET /health`

`HEAD` is supported on every route.

## Development

```sh
bun run amarbotx:check   # type-check
bun run amarbotx:test    # unit tests
bun run amarbotx:deploy  # wrangler deploy
```

## Deployment

Like the registry Worker, amarbotx is deployed through the release script:
run `bun run publish` from the repository root and pick **Amarbotx Worker** in
the product menu. It deploys with Wrangler after the other selected products
are published. `bun run amarbotx:deploy` deploys it directly.

The Worker serves `amarbot.amarcode.amarjay.com`.
