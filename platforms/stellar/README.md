# Stellar Context

Supported chains:

- Stellar

## Installation

```bash
npm install @wormhole-foundation/sdk-stellar @stellar/stellar-sdk
```

`@stellar/stellar-sdk` is a peer dependency: stellar-sdk checks transactions and RPC clients with `instanceof`, which
fails across two copies, so the app and the platform must share one.
