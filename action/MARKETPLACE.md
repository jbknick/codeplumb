# CodePlumb Architecture Gate

Checks each pull request against your architecture rules: cycles, duplicates and boundary crossings. It installs a pinned CodePlumb release, indexes your checkout on your own runner, and posts one comment on the pull request that is updated on each push. No model calls.

## Usage

```yaml
permissions:
  contents: read
  pull-requests: write
steps:
  - uses: actions/checkout@v7
    with:
      fetch-depth: 0
      ref: ${{ github.event.pull_request.head.sha }}
  - uses: jbknick/codeplumb-action@v1
```

The Action never asks for `contents: write`.

## Inputs

Each input is described in the Action reference. Only `mode` is set in the usage above by default; the rest are optional.

- [`version`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`sha256`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`github-token`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`embed`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`base`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`head`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-server`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-org`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-token`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-branches`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`mode`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-boundary-check`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
