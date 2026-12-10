# Stellar Context

Supported chains:

- Stellar

## Installation

```bash
npm install @wormhole-foundation/sdk-stellar @stellar/stellar-sdk
```

`@stellar/stellar-sdk` is a peer dependency, so the app installs the one copy that the platform shares. Transactions
and RPC clients cross package boundaries, and stellar-sdk checks them with `instanceof`, which fails across two copies.
`@wormhole-foundation/sdk` installs it for an app that uses that package.
