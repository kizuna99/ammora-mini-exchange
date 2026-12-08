# Ammora Mini Exchange

A working mini exchange on **GIWA Sepolia testnet** (chain ID 91342), built with the
official **Ammora SDK** (`@ammora-protocol/sdk`) for the **Ammora Builder Mission,
Season 2** ("Ship an exchange or launchpad with the Ammora SDK").

**Live site:** https://kizuna99.github.io/ammora-mini-exchange/

## What it does

- Connects a browser wallet (MetaMask) and switches it to GIWA Sepolia.
- Shows live ETH and $tAMM balances for the connected wallet.
- Quotes swaps directly from the Ammora pool contract (`quoteExactIn`).
- Executes real testnet swaps through the Ammora native router:
  - Buy: `swapPoolExactInNative` (ETH → $tAMM, payable, no approval needed).
  - Sell: `swapPoolExactInForNative` ($tAMM → ETH, with an exact ERC-20 approval first).
- Shows live pool state (reserves, current fee, spot price) read on-chain via the
  public GIWA Sepolia RPC, with no indexer or backend.

## Contracts (GIWA Sepolia)

| Role | Address | Source |
| --- | --- | --- |
| Ammora native router | `0x4FC91b90087288520A7bB4aA7Ab5441bb4E9C496` | Same router instance the official ammora.org Swap page executes through (verified against its on-chain swap transactions) |
| Pool tAMM/WETH (ARL Compounding) | `0x1EF92A6a9BB4bBed2b385Dd5E688F88e7965BCf8` | Pool argument of the official site's executed swaps |
| $tAMM token (6 decimals) | `0x10B3Cc2fc981277Ada576891CF649D0ABA768B06` | Token transferred by those swaps; symbol/decimals verified on-chain |
| WETH | `0x4200000000000000000000000000000000000006` | SDK reviewed deployment catalog for chain 91342 |

ABIs come from the SDK package itself: `ammoraV3NativeRouterAbi` for the router
(its `swapPoolExactInNative` selector `0xdb73c039` matches the official site's
transactions byte for byte) and `ammCompoundingPoolV3Abi` for the pool. The WETH
address and chain metadata come from `getAmmoraDeployment(91342)`.

## Tech

- Vite + vanilla JavaScript, viem for wallet/RPC, `@ammora-protocol/sdk@0.2.0`
  (the GIWA stable release).
- Fully static frontend. No backend, no API keys, no custodial anything.
- Testnet only. No real funds are involved anywhere.

## Run locally

```sh
cd source
npm install
npm run dev     # development server
npm run build   # production build into dist/
```

The repository root is the built site (GitHub Pages). The full source lives in
[`source/`](source/).
