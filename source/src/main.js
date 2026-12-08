import {
  createPublicClient,
  createWalletClient,
  custom,
  http,
  defineChain,
  erc20Abi,
  parseUnits,
  formatUnits,
  zeroAddress,
} from "viem";
import {
  ammoraV3NativeRouterAbi,
  ammCompoundingPoolV3Abi,
  getAmmoraDeployment,
} from "@ammora-protocol/sdk";

// ---------------------------------------------------------------------------
// Ammora deployment on GIWA Sepolia (chain ID 91342), from the official SDK.
// WETH and chain metadata come from the SDK's reviewed deployment catalog.
// Router and pool are the exact contracts the official ammora.org Swap page
// uses (verified on-chain against its executed swap transactions).
// ---------------------------------------------------------------------------
const deployment = getAmmoraDeployment(91342);
const WETH = deployment.contracts.tokens.wrappedNative;

const giwaSepolia = defineChain({
  id: 91342,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://sepolia-rpc.giwa.io"] } },
  blockExplorers: {
    default: { name: "GIWA Sepolia Explorer", url: "https://sepolia-explorer.giwa.io" },
  },
  testnet: true,
});

const ROUTER = "0x4FC91b90087288520A7bB4aA7Ab5441bb4E9C496"; // Ammora native router (same instance as ammora.org Swap)
const POOL = "0x1EF92A6a9BB4bBed2b385Dd5E688F88e7965BCf8"; // ARL Compounding pool tAMM/WETH
const TAMM = "0x10B3Cc2fc981277Ada576891CF649D0ABA768B06"; // $tAMM, 6 decimals
const TAMM_DECIMALS = 6;
const EXPLORER = "https://sepolia-explorer.giwa.io";

const publicClient = createPublicClient({
  chain: giwaSepolia,
  transport: http("https://sepolia-rpc.giwa.io"),
});

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let account = null;
let walletClient = null;
let direction = "buy"; // "buy": ETH -> tAMM, "sell": tAMM -> ETH
let slippageBps = 100;
let lastQuoteOut = null; // bigint, raw units of the output token
let ethBalance = 0n;
let tammBalance = 0n;
let busy = false;

const $ = (id) => document.getElementById(id);
const els = {
  connect: $("connectBtn"),
  swap: $("swapBtn"),
  flip: $("flipBtn"),
  amountIn: $("amountIn"),
  amountOut: $("amountOut"),
  balanceIn: $("balanceIn"),
  balanceOut: $("balanceOut"),
  tokenInChip: $("tokenInChip"),
  tokenOutChip: $("tokenOutChip"),
  status: $("status"),
  qRate: $("qRate"),
  qMin: $("qMin"),
  qFee: $("qFee"),
  pBase: $("pBase"),
  pQuote: $("pQuote"),
  pFee: $("pFee"),
  pPrice: $("pPrice"),
};

function setStatus(text, kind = "") {
  els.status.textContent = text;
  els.status.className = "status " + kind;
}

function fmt(raw, decimals, maxFrac = 6) {
  const s = formatUnits(raw, decimals);
  const [int, frac = ""] = s.split(".");
  const trimmed = frac.slice(0, maxFrac).replace(/0+$/, "");
  return trimmed ? `${int}.${trimmed}` : int;
}

function parseAmount(text, decimals) {
  const clean = (text || "").replace(/\s/g, "").replace(",", ".");
  if (!clean || isNaN(Number(clean))) return null;
  try {
    return parseUnits(clean, decimals);
  } catch {
    return null;
  }
}

function inToken() {
  return direction === "buy"
    ? { symbol: "ETH", decimals: 18, address: WETH, native: true }
    : { symbol: "tAMM", decimals: TAMM_DECIMALS, address: TAMM, native: false };
}
function outToken() {
  return direction === "buy"
    ? { symbol: "tAMM", decimals: TAMM_DECIMALS, address: TAMM }
    : { symbol: "ETH", decimals: 18, address: WETH };
}

// ---------------------------------------------------------------------------
// Pool info panel (read-only, works without a wallet)
// ---------------------------------------------------------------------------
async function loadPoolInfo() {
  try {
    const [reserveBase, reserveQuote, feeBps] = await Promise.all([
      publicClient.readContract({ address: POOL, abi: ammCompoundingPoolV3Abi, functionName: "reserveBase" }),
      publicClient.readContract({ address: POOL, abi: ammCompoundingPoolV3Abi, functionName: "reserveQuote" }),
      publicClient.readContract({ address: POOL, abi: ammCompoundingPoolV3Abi, functionName: "currentFeeBps" }),
    ]);
    els.pBase.textContent = `${fmt(reserveBase, TAMM_DECIMALS, 2)} tAMM`;
    els.pQuote.textContent = `${fmt(reserveQuote, 18, 4)} WETH`;
    els.pFee.textContent = `${(Number(feeBps) / 100).toFixed(2)}%`;
    if (reserveBase > 0n) {
      const price = Number(formatUnits(reserveQuote, 18)) / Number(formatUnits(reserveBase, TAMM_DECIMALS));
      els.pPrice.textContent = `1 tAMM ≈ ${price.toFixed(6)} ETH`;
    }
  } catch (e) {
    els.pBase.textContent = "gagal memuat";
    els.pQuote.textContent = "gagal memuat";
    els.pFee.textContent = "-";
    els.pPrice.textContent = "-";
  }
}

// ---------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------
async function loadBalances() {
  if (!account) {
    els.balanceIn.textContent = "Saldo: -";
    els.balanceOut.textContent = "Saldo: -";
    return;
  }
  const [eth, tamm] = await Promise.all([
    publicClient.getBalance({ address: account }),
    publicClient.readContract({ address: TAMM, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
  ]);
  ethBalance = eth;
  tammBalance = tamm;
  const balIn = direction === "buy" ? eth : tamm;
  const balOut = direction === "buy" ? tamm : eth;
  els.balanceIn.textContent = `Saldo: ${fmt(balIn, inToken().decimals)} ${inToken().symbol}`;
  els.balanceOut.textContent = `Saldo: ${fmt(balOut, outToken().decimals)} ${outToken().symbol}`;
}

// ---------------------------------------------------------------------------
// Quote (pool.quoteExactIn from the Ammora SDK pool ABI)
// ---------------------------------------------------------------------------
let quoteTimer = null;
function scheduleQuote() {
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(updateQuote, 350);
}

async function updateQuote() {
  const tin = inToken();
  const tout = outToken();
  const amountIn = parseAmount(els.amountIn.value, tin.decimals);
  lastQuoteOut = null;
  if (!amountIn || amountIn <= 0n) {
    els.amountOut.value = "";
    els.qRate.textContent = "-";
    els.qMin.textContent = "-";
    els.qFee.textContent = "-";
    refreshSwapButton();
    return;
  }
  try {
    const out = await publicClient.readContract({
      address: POOL,
      abi: ammCompoundingPoolV3Abi,
      functionName: "quoteExactIn",
      args: [tin.address, amountIn],
    });
    lastQuoteOut = out;
    els.amountOut.value = fmt(out, tout.decimals);
    const rate = Number(formatUnits(out, tout.decimals)) / Number(formatUnits(amountIn, tin.decimals));
    els.qRate.textContent = `1 ${tin.symbol} ≈ ${rate.toLocaleString("id-ID", { maximumFractionDigits: 6 })} ${tout.symbol}`;
    const minOut = (out * BigInt(10000 - slippageBps)) / 10000n;
    els.qMin.textContent = `${fmt(minOut, tout.decimals)} ${tout.symbol}`;
    const feeBps = await publicClient.readContract({
      address: POOL,
      abi: ammCompoundingPoolV3Abi,
      functionName: "currentFeeBps",
    });
    els.qFee.textContent = `${(Number(feeBps) / 100).toFixed(2)}% dari nilai swap`;
  } catch (e) {
    els.amountOut.value = "";
    els.qRate.textContent = "quote gagal, coba lagi";
    els.qMin.textContent = "-";
  }
  refreshSwapButton();
}

function refreshSwapButton() {
  if (busy) return;
  const tin = inToken();
  const amountIn = parseAmount(els.amountIn.value, tin.decimals);
  if (!account) {
    els.swap.disabled = true;
    els.swap.textContent = "Hubungkan wallet dulu";
    return;
  }
  if (!amountIn || amountIn <= 0n || !lastQuoteOut) {
    els.swap.disabled = true;
    els.swap.textContent = "Masukkan jumlah";
    return;
  }
  const bal = direction === "buy" ? ethBalance : tammBalance;
  if (amountIn > bal) {
    els.swap.disabled = true;
    els.swap.textContent = `Saldo ${tin.symbol} tidak cukup`;
    return;
  }
  els.swap.disabled = false;
  els.swap.textContent = `Swap ${tin.symbol} → ${outToken().symbol}`;
}

// ---------------------------------------------------------------------------
// Wallet connection
// ---------------------------------------------------------------------------
async function ensureChain(wc) {
  const current = await wc.getChainId();
  if (current === giwaSepolia.id) return;
  try {
    await wc.switchChain({ id: giwaSepolia.id });
  } catch (e) {
    await wc.addChain({ chain: giwaSepolia });
    await wc.switchChain({ id: giwaSepolia.id });
  }
}

async function connect() {
  if (!window.ethereum) {
    setStatus("MetaMask tidak ditemukan di browser ini. Pasang MetaMask lalu muat ulang halaman.", "err");
    return;
  }
  try {
    walletClient = createWalletClient({ chain: giwaSepolia, transport: custom(window.ethereum) });
    const addresses = await walletClient.requestAddresses();
    account = addresses[0];
    await ensureChain(walletClient);
    els.connect.textContent = `${account.slice(0, 6)}…${account.slice(-4)}`;
    setStatus("Wallet terhubung di GIWA Sepolia.", "ok");
    await loadBalances();
    await updateQuote();
  } catch (e) {
    setStatus("Koneksi wallet dibatalkan atau gagal.", "err");
  }
}

// ---------------------------------------------------------------------------
// Swap execution through the Ammora native router (SDK ABI)
// ---------------------------------------------------------------------------
async function doSwap() {
  if (!account || !walletClient || busy) return;
  const tin = inToken();
  const amountIn = parseAmount(els.amountIn.value, tin.decimals);
  if (!amountIn || !lastQuoteOut) return;
  busy = true;
  els.swap.disabled = true;
  try {
    await ensureChain(walletClient);
    // Fresh quote right before signing, so minimumAmountOut tracks live state.
    const freshOut = await publicClient.readContract({
      address: POOL,
      abi: ammCompoundingPoolV3Abi,
      functionName: "quoteExactIn",
      args: [tin.address, amountIn],
    });
    const minOut = (freshOut * BigInt(10000 - slippageBps)) / 10000n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 20 * 60);
    let hash;
    if (direction === "buy") {
      setStatus("Menunggu tanda tangan di MetaMask (swap ETH → tAMM)…");
      hash = await walletClient.writeContract({
        address: ROUTER,
        abi: ammoraV3NativeRouterAbi,
        functionName: "swapPoolExactInNative",
        args: [POOL, minOut, account, deadline, zeroAddress],
        value: amountIn,
        account,
        chain: giwaSepolia,
      });
    } else {
      const allowance = await publicClient.readContract({
        address: TAMM,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account, ROUTER],
      });
      if (allowance < amountIn) {
        setStatus("Menunggu tanda tangan persetujuan (approve tAMM) di MetaMask…");
        const approveHash = await walletClient.writeContract({
          address: TAMM,
          abi: erc20Abi,
          functionName: "approve",
          args: [ROUTER, amountIn],
          account,
          chain: giwaSepolia,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
      }
      setStatus("Menunggu tanda tangan di MetaMask (swap tAMM → ETH)…");
      hash = await walletClient.writeContract({
        address: ROUTER,
        abi: ammoraV3NativeRouterAbi,
        functionName: "swapPoolExactInForNative",
        args: [POOL, TAMM, amountIn, minOut, account, deadline, zeroAddress],
        account,
        chain: giwaSepolia,
      });
    }
    setStatus(`Transaksi terkirim, menunggu konfirmasi… ${hash.slice(0, 10)}…`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("reverted");
    setStatus(
      `Swap berhasil. Tx: ${hash} (lihat di ${EXPLORER}/tx/${hash})`,
      "ok"
    );
    els.amountIn.value = "";
    els.amountOut.value = "";
    await loadBalances();
    await loadPoolInfo();
  } catch (e) {
    const msg = (e && (e.shortMessage || e.message)) || "unknown error";
    setStatus(`Swap gagal: ${msg.slice(0, 220)}`, "err");
  } finally {
    busy = false;
    refreshSwapButton();
  }
}

// ---------------------------------------------------------------------------
// UI wiring
// ---------------------------------------------------------------------------
function applyDirection() {
  els.tokenInChip.textContent = inToken().symbol;
  els.tokenOutChip.textContent = outToken().symbol;
  els.amountIn.value = "";
  els.amountOut.value = "";
  loadBalances();
  updateQuote();
}

els.connect.addEventListener("click", connect);
els.swap.addEventListener("click", doSwap);
els.flip.addEventListener("click", () => {
  direction = direction === "buy" ? "sell" : "buy";
  applyDirection();
});
els.amountIn.addEventListener("input", scheduleQuote);
document.querySelectorAll(".slip").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll(".slip").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    slippageBps = Number(b.dataset.bps);
    updateQuote();
  })
);
document.querySelectorAll(".quick button").forEach((b) =>
  b.addEventListener("click", () => {
    const bal = direction === "buy" ? ethBalance : tammBalance;
    if (!account || bal === 0n) return;
    const pct = BigInt(b.dataset.pct);
    let amt = (bal * pct) / 100n;
    // Keep a small gas reserve when spending ETH at 100%.
    if (direction === "buy" && pct === 100n) {
      const reserve = 1000000000000000n; // 0.001 ETH
      amt = amt > reserve ? amt - reserve : 0n;
    }
    els.amountIn.value = formatUnits(amt, inToken().decimals);
    updateQuote();
  })
);

if (window.ethereum && window.ethereum.on) {
  window.ethereum.on("accountsChanged", () => window.location.reload());
  window.ethereum.on("chainChanged", () => window.location.reload());
}

// Explorer links in the contract panel.
$("aRouter").href = `${EXPLORER}/address/${ROUTER}`;
$("aPool").href = `${EXPLORER}/address/${POOL}`;
$("aTamm").href = `${EXPLORER}/address/${TAMM}`;
$("aWeth").href = `${EXPLORER}/address/${WETH}`;

loadPoolInfo();
setInterval(loadPoolInfo, 30000);
