import type {
  CanonicalInstrumentSpec,
  FeedProviderId,
  MarketAssetClass,
  MarketTimeframe,
  SessionSchedule,
} from '../../shared/marketDataTypes.js';

export const TIMEFRAME_SECONDS: Record<MarketTimeframe, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1D': 86400,
  '1W': 604800,
  '1M': 2592000,
};

export const VALID_TIMEFRAMES = Object.keys(TIMEFRAME_SECONDS) as MarketTimeframe[];

export function isValidTimeframe(raw: string): raw is MarketTimeframe {
  return Object.prototype.hasOwnProperty.call(TIMEFRAME_SECONDS, raw);
}

const SESSION_CRYPTO_24X7: SessionSchedule = {
  timezone: 'UTC',
  is24x7: true,
  tradingDays: [0, 1, 2, 3, 4, 5, 6],
  label: '24/7 Continuous Spot Crypto',
};

const SESSION_US_EQUITIES: SessionSchedule = {
  timezone: 'America/New_York',
  is24x7: false,
  openUtcHour: 13.5,
  closeUtcHour: 21,
  tradingDays: [1, 2, 3, 4, 5],
  label: 'US Equities Regular Session (Mon-Fri 13:30-21:00 UTC)',
};

const SESSION_FX_24X5: SessionSchedule = {
  timezone: 'UTC',
  is24x7: false,
  openUtcHour: 0,
  closeUtcHour: 24,
  tradingDays: [1, 2, 3, 4, 5],
  label: '24/5 Global Interbank FX (Sun 22:00 - Fri 22:00 UTC)',
};

const SESSION_METALS_24X5: SessionSchedule = {
  timezone: 'UTC',
  is24x7: false,
  openUtcHour: 0,
  closeUtcHour: 24,
  tradingDays: [1, 2, 3, 4, 5],
  label: '24/5 Spot & Futures Metals (Sun 22:00 - Fri 22:00 UTC)',
};

function stockSpec(input: {
  symbol: string;
  name: string;
  exchange: string;
  sector: string;
  marketCap?: string;
  peRatio?: number;
  dividendYield?: number;
  description: string;
  aliases?: string[];
}): CanonicalInstrumentSpec {
  return {
    symbol: input.symbol,
    name: input.name,
    exchange: input.exchange,
    assetClass: 'stocks',
    sector: input.sector,
    precision: 2,
    tickSize: 0.01,
    lotSize: 1,
    marketCap: input.marketCap,
    peRatio: input.peRatio,
    dividendYield: input.dividendYield,
    currency: 'USD',
    aliases: input.aliases,
    description: input.description,
    session: SESSION_US_EQUITIES,
    providerSymbols: {
      alpaca: input.symbol,
      polygon: input.symbol,
      twelvedata: input.symbol,
      finnhub: input.symbol,
      yahoo: input.symbol,
    },
    preferredProviders: ['alpaca', 'polygon', 'twelvedata', 'finnhub', 'yahoo'],
  };
}

function cryptoSpec(input: {
  symbol: string;
  base: string;
  name: string;
  precision: number;
  lotSize: number;
  marketCap?: string;
  description: string;
  aliases?: string[];
}): CanonicalInstrumentSpec {
  const tickSize = Number((10 ** -input.precision).toFixed(input.precision));
  return {
    symbol: input.symbol,
    name: input.name,
    exchange: 'BINANCE',
    assetClass: 'crypto',
    sector: 'Cryptocurrency',
    precision: input.precision,
    tickSize,
    lotSize: input.lotSize,
    marketCap: input.marketCap,
    currency: 'USDT',
    aliases: [
      `${input.base}USD`,
      `${input.base}/USDT`,
      `${input.base}/USD`,
      `${input.base}-USD`,
      `${input.base}-USDT`,
      ...(input.aliases ?? []),
    ],
    description: input.description,
    session: SESSION_CRYPTO_24X7,
    providerSymbols: {
      binance: input.symbol,
      polygon: `X:${input.base}USD`,
      twelvedata: `${input.base}/USD`,
      finnhub: `BINANCE:${input.symbol}`,
    },
    preferredProviders: ['binance', 'polygon', 'twelvedata', 'finnhub'],
  };
}

/** Yahoo Finance continuous futures used as keyless proxies for spot metals (others use <BASE><QUOTE>=X). */
const YAHOO_METAL_SYMBOLS: Record<string, string> = {
  XAUUSD: 'GC=F',
  XAGUSD: 'SI=F',
  XPTUSD: 'PL=F',
  XPDUSD: 'PA=F',
  XCUUSD: 'HG=F',
  XALUSD: 'ALI=F',
};

function metalSpec(input: {
  symbol: string;
  base: string;
  quote: string;
  name: string;
  exchange: string;
  sector: string;
  precision: number;
  lotSize?: number;
  description: string;
  aliases?: string[];
  oandaSymbol?: string;
}): CanonicalInstrumentSpec {
  const tickSize = Number((10 ** -input.precision).toFixed(input.precision));
  const oanda = input.oandaSymbol ?? `${input.base}_${input.quote}`;
  // shortcut: no keyless source for XAU/XAG vs EUR (Yahoo has none); they show Feed Unavailable until a key is connected.
  const yahooMetal = YAHOO_METAL_SYMBOLS[input.symbol];
  return {
    symbol: input.symbol,
    name: input.name,
    exchange: input.exchange,
    assetClass: 'metals',
    sector: input.sector,
    precision: input.precision,
    tickSize,
    lotSize: input.lotSize ?? 1,
    currency: input.quote,
    aliases: [
      `${input.base}/${input.quote}`,
      `${input.base}_${input.quote}`,
      ...(input.aliases ?? []),
    ],
    description: input.description,
    session: SESSION_METALS_24X5,
    providerSymbols: {
      twelvedata: `${input.base}/${input.quote}`,
      oanda,
      polygon: `C:${input.symbol}`,
      finnhub: `OANDA:${oanda}`,
      ...(yahooMetal ? { yahoo: yahooMetal } : {}),
    },
    preferredProviders: yahooMetal
      ? ['twelvedata', 'oanda', 'polygon', 'finnhub', 'yahoo']
      : ['twelvedata', 'oanda', 'polygon', 'finnhub'],
  };
}

function fxSpec(input: {
  symbol: string;
  name: string;
  sector: string;
  precision: number;
  description: string;
  aliases?: string[];
}): CanonicalInstrumentSpec {
  const base = input.symbol.slice(0, 3);
  const quote = input.symbol.slice(3, 6);
  const tickSize = Number((10 ** -input.precision).toFixed(input.precision));
  const oanda = `${base}_${quote}`;
  return {
    symbol: input.symbol,
    name: input.name,
    exchange: 'FX_IDC',
    assetClass: 'forex',
    sector: input.sector,
    precision: input.precision,
    tickSize,
    lotSize: 1000,
    currency: quote,
    aliases: [`${base}/${quote}`, oanda, ...(input.aliases ?? [])],
    description: input.description,
    session: SESSION_FX_24X5,
    providerSymbols: {
      twelvedata: `${base}/${quote}`,
      oanda,
      polygon: `C:${input.symbol}`,
      finnhub: `OANDA:${oanda}`,
      yahoo: input.symbol === 'USDCNH' ? 'CNH=X' : `${base}${quote}=X`,
    },
    preferredProviders: ['twelvedata', 'oanda', 'polygon', 'finnhub', 'yahoo'],
  };
}

export const CANONICAL_CATALOG: readonly CanonicalInstrumentSpec[] = [
  // ==========================================================================
  // US Equities & Liquid Broad-Market ETFs (23 instruments)
  // ==========================================================================
  stockSpec({
    symbol: 'AAPL',
    name: 'Apple Inc.',
    exchange: 'NASDAQ',
    sector: 'Technology',
    marketCap: '3.48T',
    peRatio: 35.2,
    dividendYield: 0.44,
    description: 'Consumer hardware, silicon, and digital services leader listed on NASDAQ.',
  }),
  stockSpec({
    symbol: 'NVDA',
    name: 'NVIDIA Corporation',
    exchange: 'NASDAQ',
    sector: 'Semiconductors',
    marketCap: '3.46T',
    peRatio: 54.8,
    dividendYield: 0.03,
    description: 'Accelerated computing, AI data center GPU, and networking semiconductor leader.',
  }),
  stockSpec({
    symbol: 'TSLA',
    name: 'Tesla, Inc.',
    exchange: 'NASDAQ',
    sector: 'Automotive & Energy',
    marketCap: '1.08T',
    peRatio: 92.4,
    description: 'Electric vehicles, autonomy software, and grid-scale energy storage manufacturer.',
  }),
  stockSpec({
    symbol: 'MSFT',
    name: 'Microsoft Corporation',
    exchange: 'NASDAQ',
    sector: 'Technology',
    marketCap: '3.11T',
    peRatio: 34.6,
    dividendYield: 0.79,
    description: 'Enterprise cloud infrastructure (Azure), productivity software, and AI platform.',
  }),
  stockSpec({
    symbol: 'NFLX',
    name: 'Netflix, Inc.',
    exchange: 'NASDAQ',
    sector: 'Communication Services',
    marketCap: '371B',
    peRatio: 44.1,
    description: 'Global subscription streaming entertainment and studio content platform.',
  }),
  stockSpec({
    symbol: 'AMZN',
    name: 'Amazon.com, Inc.',
    exchange: 'NASDAQ',
    sector: 'Consumer Cyclical',
    marketCap: '2.18T',
    peRatio: 44.5,
    description: 'Global e-commerce logistics network and Amazon Web Services cloud computing.',
  }),
  stockSpec({
    symbol: 'GOOGL',
    name: 'Alphabet Inc.',
    exchange: 'NASDAQ',
    sector: 'Technology',
    marketCap: '2.21T',
    peRatio: 23.8,
    description: 'Search, YouTube digital media, Google Cloud, and frontier AI research.',
    aliases: ['GOOG'],
  }),
  stockSpec({
    symbol: 'META',
    name: 'Meta Platforms, Inc.',
    exchange: 'NASDAQ',
    sector: 'Technology',
    marketCap: '1.50T',
    peRatio: 27.6,
    description: 'Global social communication platforms, digital advertising, and XR computing.',
  }),
  stockSpec({
    symbol: 'AMD',
    name: 'Advanced Micro Devices',
    exchange: 'NASDAQ',
    sector: 'Semiconductors',
    marketCap: '241B',
    peRatio: 42.1,
    description: 'High-performance x86 server CPUs, adaptive SoCs, and data-center GPUs.',
  }),
  stockSpec({
    symbol: 'AVGO',
    name: 'Broadcom Inc.',
    exchange: 'NASDAQ',
    sector: 'Semiconductors',
    marketCap: '825B',
    peRatio: 39.4,
    description: 'Custom AI ASICs, Ethernet switching silicon, and enterprise infrastructure software.',
  }),
  stockSpec({
    symbol: 'ORCL',
    name: 'Oracle Corporation',
    exchange: 'NYSE',
    sector: 'Technology',
    marketCap: '512B',
    peRatio: 32.8,
    description: 'Enterprise relational database systems, ERP applications, and OCI cloud.',
  }),
  stockSpec({
    symbol: 'COST',
    name: 'Costco Wholesale Corp.',
    exchange: 'NASDAQ',
    sector: 'Consumer Retail',
    marketCap: '412B',
    peRatio: 54.2,
    description: 'Membership-only warehouse retail club operator across North America and globally.',
  }),
  stockSpec({
    symbol: 'WMT',
    name: 'Walmart Inc.',
    exchange: 'NYSE',
    sector: 'Consumer Retail',
    marketCap: '720B',
    peRatio: 36.1,
    description: 'Omnichannel consumer staples, grocery, and global retail distribution giant.',
  }),
  stockSpec({
    symbol: 'JPM',
    name: 'JPMorgan Chase & Co.',
    exchange: 'NYSE',
    sector: 'Financials',
    marketCap: '688B',
    peRatio: 13.4,
    description: 'Diversified global investment bank, commercial banking, and asset management.',
  }),
  stockSpec({
    symbol: 'GS',
    name: 'Goldman Sachs Group',
    exchange: 'NYSE',
    sector: 'Financials',
    marketCap: '186B',
    peRatio: 16.8,
    description: 'Global investment banking, institutional markets trading, and wealth management.',
  }),
  stockSpec({
    symbol: 'V',
    name: 'Visa Inc.',
    exchange: 'NYSE',
    sector: 'Financials',
    marketCap: '614B',
    peRatio: 30.9,
    description: 'Global electronic payments network facilitating retail and cross-border settlement.',
  }),
  stockSpec({
    symbol: 'MA',
    name: 'Mastercard Incorporated',
    exchange: 'NYSE',
    sector: 'Financials',
    marketCap: '482B',
    peRatio: 37.5,
    description: 'Global payment processing network and value-added fraud analytics services.',
  }),
  stockSpec({
    symbol: 'XOM',
    name: 'Exxon Mobil Corporation',
    exchange: 'NYSE',
    sector: 'Energy',
    marketCap: '522B',
    peRatio: 14.7,
    description: 'Integrated upstream oil & gas, LNG, refining, and specialty petrochemicals.',
  }),
  stockSpec({
    symbol: 'CVX',
    name: 'Chevron Corporation',
    exchange: 'NYSE',
    sector: 'Energy',
    marketCap: '286B',
    peRatio: 16.2,
    description: 'Global integrated energy producer spanning Permian shale, LNG, and downstream.',
  }),
  stockSpec({
    symbol: 'LLY',
    name: 'Eli Lilly and Company',
    exchange: 'NYSE',
    sector: 'Healthcare',
    marketCap: '744B',
    peRatio: 78.4,
    description: 'Global biopharmaceutical innovator in metabolic, oncology, and immunology therapies.',
  }),
  stockSpec({
    symbol: 'UNH',
    name: 'UnitedHealth Group',
    exchange: 'NYSE',
    sector: 'Healthcare',
    marketCap: '548B',
    peRatio: 22.1,
    description: 'Managed healthcare benefits and Optum clinical services & health analytics.',
  }),
  stockSpec({
    symbol: 'SPY',
    name: 'SPDR S&P 500 ETF Trust',
    exchange: 'NYSE ARCA',
    sector: 'Broad Market ETF',
    marketCap: '610B',
    description: 'Flagship exchange-traded fund tracking the S&P 500 large-cap US equity index.',
  }),
  stockSpec({
    symbol: 'QQQ',
    name: 'Invesco QQQ Trust',
    exchange: 'NASDAQ',
    sector: 'Technology',
    marketCap: '310B',
    description: 'Exchange-traded fund tracking the 100 largest non-financial NASDAQ companies.',
  }),

  // ==========================================================================
  // Spot Cryptocurrencies (5 instruments — live public Binance WS + REST)
  // ==========================================================================
  cryptoSpec({
    symbol: 'BTCUSDT',
    base: 'BTC',
    name: 'Bitcoin / TetherUS',
    precision: 2,
    lotSize: 0.0001,
    marketCap: '1.85T',
    description: 'Spot Bitcoin quoted in USDT on Binance continuous 24/7 order book.',
  }),
  cryptoSpec({
    symbol: 'ETHUSDT',
    base: 'ETH',
    name: 'Ethereum / TetherUS',
    precision: 2,
    lotSize: 0.001,
    marketCap: '395B',
    description: 'Spot Ethereum smart-contract platform native asset quoted in USDT.',
  }),
  cryptoSpec({
    symbol: 'SOLUSDT',
    base: 'SOL',
    name: 'Solana / TetherUS',
    precision: 2,
    lotSize: 0.01,
    marketCap: '112B',
    description: 'Spot Solana high-throughput Layer-1 blockchain asset quoted in USDT.',
  }),
  cryptoSpec({
    symbol: 'BNBUSDT',
    base: 'BNB',
    name: 'BNB / TetherUS',
    precision: 2,
    lotSize: 0.01,
    marketCap: '93B',
    description: 'Spot BNB Chain ecosystem utility asset quoted in USDT.',
  }),
  cryptoSpec({
    symbol: 'XRPUSDT',
    base: 'XRP',
    name: 'XRP / TetherUS',
    precision: 4,
    lotSize: 1,
    marketCap: '85B',
    description: 'Spot XRP cross-border settlement ledger native asset quoted in USDT.',
  }),

  // ==========================================================================
  // Major Global Benchmarks & Dollar Index (4 instruments)
  // ==========================================================================
  {
    symbol: 'SPX',
    name: 'S&P 500 Index',
    exchange: 'SP',
    assetClass: 'indices',
    sector: 'Broad Market Index',
    precision: 2,
    tickSize: 0.01,
    lotSize: 1,
    currency: 'USD',
    aliases: ['^GSPC', 'US500', 'SP500'],
    description: 'Market-cap weighted benchmark of 500 leading U.S. publicly traded companies.',
    session: SESSION_US_EQUITIES,
    providerSymbols: {
      polygon: 'I:SPX',
      twelvedata: 'SPX',
      finnhub: '^GSPC',
      oanda: 'SPX500_USD',
      yahoo: '^GSPC',
    },
    preferredProviders: ['polygon', 'twelvedata', 'oanda', 'finnhub', 'yahoo'],
  },
  {
    symbol: 'NDX',
    name: 'Nasdaq 100 Index',
    exchange: 'NASDAQ',
    assetClass: 'indices',
    sector: 'Technology Index',
    precision: 2,
    tickSize: 0.01,
    lotSize: 1,
    currency: 'USD',
    aliases: ['NDQ', '^NDX', 'NAS100', 'US100'],
    description: 'Modified cap-weighted index of the 100 largest non-financial NASDAQ equities.',
    session: SESSION_US_EQUITIES,
    providerSymbols: {
      polygon: 'I:NDX',
      twelvedata: 'NDX',
      finnhub: '^NDX',
      oanda: 'NAS100_USD',
      yahoo: '^NDX',
    },
    preferredProviders: ['polygon', 'twelvedata', 'oanda', 'finnhub', 'yahoo'],
  },
  {
    symbol: 'DJI',
    name: 'Dow Jones Industrial Average',
    exchange: 'DJ',
    assetClass: 'indices',
    sector: 'Industrial Index',
    precision: 2,
    tickSize: 0.01,
    lotSize: 1,
    currency: 'USD',
    aliases: ['^DJI', 'US30', 'DJIA'],
    description: 'Price-weighted index of 30 blue-chip U.S. industrial and financial leaders.',
    session: SESSION_US_EQUITIES,
    providerSymbols: {
      polygon: 'I:DJI',
      twelvedata: 'DJI',
      finnhub: '^DJI',
      oanda: 'US30_USD',
      yahoo: '^DJI',
    },
    preferredProviders: ['polygon', 'twelvedata', 'oanda', 'finnhub', 'yahoo'],
  },
  {
    symbol: 'DXY',
    name: 'U.S. Dollar Currency Index',
    exchange: 'ICEUS',
    assetClass: 'indices',
    sector: 'Currency Index',
    precision: 3,
    tickSize: 0.001,
    lotSize: 1,
    currency: 'USD',
    aliases: ['USDX', 'DX-Y.NYB'],
    description: 'Geometric trade-weighted index of the U.S. Dollar against six G10 currencies.',
    session: SESSION_FX_24X5,
    providerSymbols: {
      polygon: 'I:DXY',
      twelvedata: 'DXY',
      finnhub: 'ICE:DX',
      yahoo: 'DX-Y.NYB',
    },
    preferredProviders: ['twelvedata', 'polygon', 'finnhub', 'yahoo'],
  },

  // ==========================================================================
  // Precious & Industrial Metals (8 instruments)
  // ==========================================================================
  metalSpec({
    symbol: 'XAUUSD',
    base: 'XAU',
    quote: 'USD',
    name: 'Gold Spot / U.S. Dollar',
    exchange: 'OANDA',
    sector: 'Precious Metal',
    precision: 2,
    description: 'London OTC spot Gold per troy ounce quoted in U.S. Dollars.',
    aliases: ['GOLD', 'GC', 'GC1!', 'GC=F'],
  }),
  metalSpec({
    symbol: 'XAGUSD',
    base: 'XAG',
    quote: 'USD',
    name: 'Silver Spot / U.S. Dollar',
    exchange: 'OANDA',
    sector: 'Precious Metal',
    precision: 3,
    description: 'Spot Silver per troy ounce quoted in U.S. Dollars.',
    aliases: ['SILVER', 'SI', 'SI1!', 'SI=F'],
  }),
  metalSpec({
    symbol: 'XPTUSD',
    base: 'XPT',
    quote: 'USD',
    name: 'Platinum Spot / U.S. Dollar',
    exchange: 'OANDA',
    sector: 'Precious Metal',
    precision: 2,
    description: 'Spot Platinum per troy ounce quoted in U.S. Dollars.',
    aliases: ['PLATINUM', 'PL', 'PL1!', 'PL=F'],
  }),
  metalSpec({
    symbol: 'XPDUSD',
    base: 'XPD',
    quote: 'USD',
    name: 'Palladium Spot / U.S. Dollar',
    exchange: 'OANDA',
    sector: 'Precious Metal',
    precision: 2,
    description: 'Spot Palladium per troy ounce quoted in U.S. Dollars.',
    aliases: ['PALLADIUM', 'PA', 'PA1!', 'PA=F'],
  }),
  metalSpec({
    symbol: 'XCUUSD',
    base: 'XCU',
    quote: 'USD',
    name: 'High-Grade Copper / U.S. Dollar',
    exchange: 'COMEX',
    sector: 'Industrial Metal',
    precision: 4,
    description: 'High-grade industrial Copper benchmark quoted in U.S. Dollars.',
    aliases: ['COPPER', 'HG', 'HG1!', 'HG=F'],
  }),
  metalSpec({
    symbol: 'XALUSD',
    base: 'XAL',
    quote: 'USD',
    name: 'Aluminum Futures / U.S. Dollar',
    exchange: 'COMEX',
    sector: 'Industrial Metal',
    precision: 2,
    description: 'Primary Aluminum benchmark quoted in U.S. Dollars.',
    aliases: ['ALUMINUM', 'ALI', 'ALI=F'],
  }),
  metalSpec({
    symbol: 'XAUEUR',
    base: 'XAU',
    quote: 'EUR',
    name: 'Gold / Euro',
    exchange: 'OANDA',
    sector: 'Precious Metal',
    precision: 2,
    description: 'Spot Gold per troy ounce quoted in Euros.',
    aliases: ['GOLDEUR', 'XAUEUR=X'],
  }),
  metalSpec({
    symbol: 'XAGEUR',
    base: 'XAG',
    quote: 'EUR',
    name: 'Silver / Euro',
    exchange: 'OANDA',
    sector: 'Precious Metal',
    precision: 3,
    description: 'Spot Silver per troy ounce quoted in Euros.',
    aliases: ['SILVEREUR', 'XAGEUR=X'],
  }),

  // ==========================================================================
  // Forex — G10 Majors, 21 Minor Crosses & 9 Liquid Exotics (37 instruments)
  // ==========================================================================
  fxSpec({
    symbol: 'EURUSD',
    name: 'Euro / U.S. Dollar',
    sector: 'Major FX Pair',
    precision: 4,
    description: 'Most liquid global FX pair: Euro against U.S. Dollar.',
    aliases: ['FIBER', 'EURUSD=X'],
  }),
  fxSpec({
    symbol: 'GBPUSD',
    name: 'British Pound / U.S. Dollar',
    sector: 'Major FX Pair',
    precision: 4,
    description: 'British Pound Sterling against U.S. Dollar (Cable).',
    aliases: ['CABLE', 'GBPUSD=X'],
  }),
  fxSpec({
    symbol: 'USDJPY',
    name: 'U.S. Dollar / Japanese Yen',
    sector: 'Major FX Pair',
    precision: 3,
    description: 'U.S. Dollar against Japanese Yen.',
    aliases: ['GOPHER', 'JPY=X'],
  }),
  fxSpec({
    symbol: 'USDCHF',
    name: 'U.S. Dollar / Swiss Franc',
    sector: 'Major FX Pair',
    precision: 4,
    description: 'U.S. Dollar against Swiss Franc safe-haven currency.',
    aliases: ['SWISSIE', 'CHF=X'],
  }),
  fxSpec({
    symbol: 'AUDUSD',
    name: 'Australian Dollar / U.S. Dollar',
    sector: 'Major FX Pair',
    precision: 4,
    description: 'Commodity-linked Australian Dollar against U.S. Dollar.',
    aliases: ['AUSSIE', 'AUDUSD=X'],
  }),
  fxSpec({
    symbol: 'USDCAD',
    name: 'U.S. Dollar / Canadian Dollar',
    sector: 'Major FX Pair',
    precision: 4,
    description: 'U.S. Dollar against energy-linked Canadian Dollar.',
    aliases: ['LOONIE', 'CAD=X'],
  }),
  fxSpec({
    symbol: 'NZDUSD',
    name: 'New Zealand Dollar / U.S. Dollar',
    sector: 'Major FX Pair',
    precision: 4,
    description: 'New Zealand Dollar against U.S. Dollar.',
    aliases: ['KIWI', 'NZDUSD=X'],
  }),
  fxSpec({
    symbol: 'EURGBP',
    name: 'Euro / British Pound',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Eurozone currency cross against British Pound Sterling.',
  }),
  fxSpec({
    symbol: 'EURJPY',
    name: 'Euro / Japanese Yen',
    sector: 'Minor FX Cross',
    precision: 3,
    description: 'Euro carry cross against Japanese Yen.',
  }),
  fxSpec({
    symbol: 'GBPJPY',
    name: 'British Pound / Japanese Yen',
    sector: 'Minor FX Cross',
    precision: 3,
    description: 'High-beta British Pound cross against Japanese Yen.',
    aliases: ['DRAGON'],
  }),
  fxSpec({
    symbol: 'AUDJPY',
    name: 'Australian Dollar / Japanese Yen',
    sector: 'Minor FX Cross',
    precision: 3,
    description: 'Risk-sentiment barometer cross: Australian Dollar vs Japanese Yen.',
  }),
  fxSpec({
    symbol: 'EURAUD',
    name: 'Euro / Australian Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Euro cross against Australian Dollar.',
  }),
  fxSpec({
    symbol: 'EURCHF',
    name: 'Euro / Swiss Franc',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Core European cross: Euro against Swiss Franc.',
  }),
  fxSpec({
    symbol: 'EURCAD',
    name: 'Euro / Canadian Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Euro cross against Canadian Dollar.',
  }),
  fxSpec({
    symbol: 'EURNZD',
    name: 'Euro / New Zealand Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Euro cross against New Zealand Dollar.',
  }),
  fxSpec({
    symbol: 'GBPCHF',
    name: 'British Pound / Swiss Franc',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'British Pound cross against Swiss Franc.',
  }),
  fxSpec({
    symbol: 'GBPAUD',
    name: 'British Pound / Australian Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'British Pound cross against Australian Dollar.',
  }),
  fxSpec({
    symbol: 'GBPCAD',
    name: 'British Pound / Canadian Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'British Pound cross against Canadian Dollar.',
  }),
  fxSpec({
    symbol: 'GBPNZD',
    name: 'British Pound / New Zealand Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'British Pound cross against New Zealand Dollar.',
  }),
  fxSpec({
    symbol: 'CADJPY',
    name: 'Canadian Dollar / Japanese Yen',
    sector: 'Minor FX Cross',
    precision: 3,
    description: 'Canadian Dollar cross against Japanese Yen.',
  }),
  fxSpec({
    symbol: 'CHFJPY',
    name: 'Swiss Franc / Japanese Yen',
    sector: 'Minor FX Cross',
    precision: 3,
    description: 'Safe-haven funding cross: Swiss Franc against Japanese Yen.',
  }),
  fxSpec({
    symbol: 'NZDJPY',
    name: 'New Zealand Dollar / Japanese Yen',
    sector: 'Minor FX Cross',
    precision: 3,
    description: 'New Zealand Dollar carry cross against Japanese Yen.',
  }),
  fxSpec({
    symbol: 'AUDNZD',
    name: 'Australian Dollar / New Zealand Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Antipodean cross: Australian Dollar against New Zealand Dollar.',
  }),
  fxSpec({
    symbol: 'AUDCAD',
    name: 'Australian Dollar / Canadian Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Commodity bloc cross: Australian Dollar against Canadian Dollar.',
  }),
  fxSpec({
    symbol: 'AUDCHF',
    name: 'Australian Dollar / Swiss Franc',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Australian Dollar cross against Swiss Franc.',
  }),
  fxSpec({
    symbol: 'CADCHF',
    name: 'Canadian Dollar / Swiss Franc',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'Canadian Dollar cross against Swiss Franc.',
  }),
  fxSpec({
    symbol: 'NZDCAD',
    name: 'New Zealand Dollar / Canadian Dollar',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'New Zealand Dollar cross against Canadian Dollar.',
  }),
  fxSpec({
    symbol: 'NZDCHF',
    name: 'New Zealand Dollar / Swiss Franc',
    sector: 'Minor FX Cross',
    precision: 4,
    description: 'New Zealand Dollar cross against Swiss Franc.',
  }),
  fxSpec({
    symbol: 'USDINR',
    name: 'U.S. Dollar / Indian Rupee',
    sector: 'Exotic FX Pair',
    precision: 3,
    description: 'U.S. Dollar against Indian Rupee.',
  }),
  fxSpec({
    symbol: 'USDMXN',
    name: 'U.S. Dollar / Mexican Peso',
    sector: 'Exotic FX Pair',
    precision: 4,
    description: 'U.S. Dollar against liquid LatAm Mexican Peso.',
  }),
  fxSpec({
    symbol: 'USDSGD',
    name: 'U.S. Dollar / Singapore Dollar',
    sector: 'Exotic FX Pair',
    precision: 4,
    description: 'U.S. Dollar against MAS-managed Singapore Dollar.',
  }),
  fxSpec({
    symbol: 'USDZAR',
    name: 'U.S. Dollar / South African Rand',
    sector: 'Exotic FX Pair',
    precision: 4,
    description: 'U.S. Dollar against emerging-market South African Rand.',
  }),
  fxSpec({
    symbol: 'USDTRY',
    name: 'U.S. Dollar / Turkish Lira',
    sector: 'Exotic FX Pair',
    precision: 4,
    description: 'U.S. Dollar against Turkish Lira.',
  }),
  fxSpec({
    symbol: 'USDCNH',
    name: 'U.S. Dollar / Offshore Chinese Yuan',
    sector: 'Exotic FX Pair',
    precision: 4,
    description: 'U.S. Dollar against offshore Chinese Renminbi (CNH).',
    aliases: ['USDCNY'],
  }),
  fxSpec({
    symbol: 'USDHKD',
    name: 'U.S. Dollar / Hong Kong Dollar',
    sector: 'Exotic FX Pair',
    precision: 4,
    description: 'U.S. Dollar against linked-band Hong Kong Dollar.',
  }),
  fxSpec({
    symbol: 'USDSEK',
    name: 'U.S. Dollar / Swedish Krona',
    sector: 'Scandinavian FX',
    precision: 4,
    description: 'U.S. Dollar against Swedish Krona.',
  }),
  fxSpec({
    symbol: 'USDNOK',
    name: 'U.S. Dollar / Norwegian Krone',
    sector: 'Scandinavian FX',
    precision: 4,
    description: 'U.S. Dollar against energy-linked Norwegian Krone.',
  }),
];

const SPEC_BY_SYMBOL = new Map<string, CanonicalInstrumentSpec>();
const ALIAS_TO_CANONICAL = new Map<string, string>();
const PROVIDER_SYMBOL_TO_CANONICAL = new Map<string, string>();

for (const spec of CANONICAL_CATALOG) {
  SPEC_BY_SYMBOL.set(spec.symbol, spec);
  ALIAS_TO_CANONICAL.set(spec.symbol.toUpperCase(), spec.symbol);

  if (spec.aliases) {
    for (const alias of spec.aliases) {
      ALIAS_TO_CANONICAL.set(alias.trim().toUpperCase(), spec.symbol);
    }
  }

  for (const [providerId, providerSymbol] of Object.entries(spec.providerSymbols)) {
    if (!providerSymbol) continue;
    const upperProviderSym = providerSymbol.trim().toUpperCase();
    PROVIDER_SYMBOL_TO_CANONICAL.set(`${providerId}:${upperProviderSym}`, spec.symbol);
    if (!ALIAS_TO_CANONICAL.has(upperProviderSym)) {
      ALIAS_TO_CANONICAL.set(upperProviderSym, spec.symbol);
    }
  }
}

/**
 * Normalizes any raw symbol, alias, or exchange/provider-qualified ticker
 * (e.g. `BTCUSD`, `XAU/USD`, `OANDA:XAU_USD`, `C:EURUSD`, `NASDAQ:AAPL`)
 * to its canonical catalog symbol, or returns `null` if unknown.
 */
export function normalizeSymbol(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;

  const direct = ALIAS_TO_CANONICAL.get(trimmed);
  if (direct) return direct;

  // Strip exchange prefixes like NASDAQ:AAPL, NYSE:JPM, FX_IDC:EURUSD
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const suffix = trimmed.slice(colonIdx + 1);
    const fromSuffix = ALIAS_TO_CANONICAL.get(suffix);
    if (fromSuffix) return fromSuffix;
  }

  // Try removing slash/underscore/dash separators (e.g. EUR/USD -> EURUSD, XAU_USD -> XAUUSD)
  const compact = trimmed.replace(/[/_\-\s]/g, '');
  const fromCompact = ALIAS_TO_CANONICAL.get(compact);
  if (fromCompact) return fromCompact;

  return null;
}

/** Resolves a provider-native symbol (e.g. `OANDA:XAU_USD`, `C:EURUSD`, `BTCUSDT`) to canonical symbol. */
export function resolveSymbolFromProvider(
  provider: FeedProviderId,
  providerSymbol: string,
): string | null {
  const upper = providerSymbol.trim().toUpperCase();
  if (!upper) return null;
  const exact = PROVIDER_SYMBOL_TO_CANONICAL.get(`${provider}:${upper}`);
  if (exact) return exact;
  return normalizeSymbol(upper);
}

/** Returns the provider-native symbol for a canonical symbol, if supported by that provider. */
export function getProviderSymbol(
  symbol: string,
  provider: FeedProviderId,
): string | null {
  const spec = getInstrumentSpec(symbol);
  if (spec) {
    return spec.providerSymbols[provider] ?? null;
  }
  return null;
}

export function getInstrumentSpec(symbol: string): CanonicalInstrumentSpec | null {
  const canonical = normalizeSymbol(symbol);
  if (!canonical) return null;
  return SPEC_BY_SYMBOL.get(canonical) ?? null;
}

export function listInstrumentSpecs(opts?: {
  q?: string;
  assetClass?: MarketAssetClass | 'all';
  provider?: FeedProviderId;
}): CanonicalInstrumentSpec[] {
  const query = opts?.q?.trim().toLowerCase() ?? '';
  const assetClass = opts?.assetClass ?? 'all';
  const provider = opts?.provider;

  return CANONICAL_CATALOG.filter((spec) => {
    if (assetClass !== 'all' && spec.assetClass !== assetClass) {
      return false;
    }
    if (provider && !spec.providerSymbols[provider]) {
      return false;
    }
    if (!query) return true;
    const aliasHit = spec.aliases?.some((a) => a.toLowerCase().includes(query)) ?? false;
    return (
      spec.symbol.toLowerCase().includes(query) ||
      spec.name.toLowerCase().includes(query) ||
      spec.exchange.toLowerCase().includes(query) ||
      spec.sector.toLowerCase().includes(query) ||
      aliasHit
    );
  });
}

/**
 * Evaluates whether the instrument's primary trading session is currently open at `nowMs` (UTC).
 */
export function isMarketSessionOpen(
  spec: CanonicalInstrumentSpec,
  nowMs = Date.now(),
): boolean {
  const { session } = spec;
  if (session.is24x7) {
    return true;
  }

  const dt = new Date(nowMs);
  const utcDay = dt.getUTCDay(); // 0 = Sun ... 6 = Sat
  const utcHour = dt.getUTCHours() + dt.getUTCMinutes() / 60 + dt.getUTCSeconds() / 3600;

  // 24/5 interbank FX & spot metals schedule: Sun 22:00 UTC -> Fri 22:00 UTC
  if (
    (spec.assetClass === 'forex' || spec.assetClass === 'metals') &&
    session.openUtcHour === 0 &&
    session.closeUtcHour === 24
  ) {
    if (utcDay === 6) return false;
    if (utcDay === 0) return utcHour >= 22;
    if (utcDay === 5) return utcHour < 22;
    return true;
  }

  if (!session.tradingDays.includes(utcDay)) {
    return false;
  }

  if (session.openUtcHour !== undefined && session.closeUtcHour !== undefined) {
    if (session.openUtcHour < session.closeUtcHour) {
      return utcHour >= session.openUtcHour && utcHour < session.closeUtcHour;
    }
    return utcHour >= session.openUtcHour || utcHour < session.closeUtcHour;
  }

  return true;
}
