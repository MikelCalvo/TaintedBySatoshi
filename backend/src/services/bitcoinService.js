const dbService = require("./dbService");
const { verifySpendPath, optionalPath } = require("./spendPath");
const logger = require("../utils/logger");

let SATOSHI_ADDRESSES = [];
let SATOSHI_ADDRESS_SET = new Set();
let SATOSHI_NOTES = {};
function reloadSeeds() {
  const data = require("../../data/satoshiAddresses");
  SATOSHI_ADDRESSES = data.SATOSHI_ADDRESSES || [];
  SATOSHI_ADDRESS_SET = new Set(SATOSHI_ADDRESSES);
  SATOSHI_NOTES = data.SATOSHI_NOTES || {};
}
try {
  reloadSeeds();
} catch (error) {
  logger.warn("Note: satoshiAddresses.js not found. Run initialization first.");
}

function hopEdge(from, to, record) {
  return {
    from,
    to,
    txHash: record.t,
    amount: record.n,
    hops: record.d,
  };
}

// Legacy wallet pointers describe addresses, not immutable spend provenance.
// A partial or inconsistent summary is less useful than an explicit gap.
async function buildConnectionPath(db, address, record, maxDepth = 128, signal) {
  if (!Number.isSafeInteger(record?.d) || record.d > maxDepth || !record.o) return [];
  const reversed = [];
  const visited = new Set([address]);
  let current = record;
  while (current.d > 0) {
    if (!current.p || !current.t || visited.has(current.p) || signal?.aborted) return [];
    reversed.push(hopEdge(current.p, address, current));
    visited.add(current.p);
    address = current.p;
    const expected = current.d - 1;
    try {
      current = await db.get(`a:${address}`);
    } catch (error) {
      if (error.code === "LEVEL_NOT_FOUND") return [];
      throw error;
    }
    if (current?.d !== expected || current.o !== record.o) return [];
  }
  return address === record.o ? reversed.reverse() : [];
}

function publicWallet(address, record, extra = {}) {
  return {
    address,
    isConnected: true,
    isSatoshiAddress: SATOSHI_ADDRESS_SET.has(address),
    degree: record.d,
    hops: record.d,
    origin: record.o || null,
    parent: record.p || null,
    txHash: record.t || null,
    amount: record.n || 0,
    ...extra,
  };
}

async function checkAddressConnection(address, options = {}) {
  try {
    const db = await dbService.init();

    if (SATOSHI_ADDRESS_SET.has(address)) {
      return {
        isConnected: true,
        isSatoshiAddress: true,
        degree: 0,
        hops: 0,
        origin: address,
        note: SATOSHI_NOTES[address] || "Included in the tracked seed set",
        connectionPath: [],
        transactions: [],
      };
    }

    let timeout;
    let taintedInfo;
    try {
      taintedInfo = await Promise.race([
        db.get(`a:${address}`).catch((error) => {
          if (error.code === "LEVEL_NOT_FOUND") return null;
          throw error;
        }),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Database operation timeout")), 15000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }

    if (!taintedInfo) {
      return {
        isConnected: false,
        isSatoshiAddress: false,
        degree: 0,
        hops: 0,
        origin: null,
        connectionPath: [],
        transactions: [],
      };
    }

    const indexed = taintedInfo.v !== undefined;
    const connectionPath = indexed
      ? await verifySpendPath(db, address, taintedInfo, options)
      : await optionalPath(options.signal, signal => buildConnectionPath(db, address, taintedInfo, 128, signal));
    const pathStatus = connectionPath.length ? (indexed ? "verified" : "summary") : "unavailable";
    return {
      isConnected: true,
      isSatoshiAddress: false,
      degree: taintedInfo.d,
      hops: taintedInfo.d,
      origin: taintedInfo.o || null,
      pathStatus,
      connectionPath,
      transactions: connectionPath.map((edge) => ({
        hash: edge.txHash,
        amount: edge.amount,
      })),
    };
  } catch (error) {
    logger.error("Database error:", error);
    throw error;
  }
}

async function listTaintedWallets(query = {}) {
  const { parseWalletListQuery } = require("../utils/validation");
  const { queryWallets, needsHopIndex } = require("./walletQueryService");
  const normalized = parseWalletListQuery(query);
  const db = await dbService.init();
  if (needsHopIndex(normalized)) {
    const index = require("./walletIndexService");
    // Bootstrap starts the backfill after seeds. Requests never race seed writes.
    if (!index.isReady()) {
      const error = new Error("Preparing global wallet filters");
      error.code = "WALLET_INDEX_BUILDING";
      error.index = index.getStatus();
      throw error;
    }
  }
  const result = await queryWallets(db, normalized);
  return { ...result, wallets: result.wallets.map(wallet => ({
    ...wallet, isSatoshiAddress: SATOSHI_ADDRESS_SET.has(wallet.address),
  })) };
}

module.exports = {
  checkAddressConnection,
  buildConnectionPath,
  listTaintedWallets,
  reloadSeeds,
  get SATOSHI_ADDRESSES() { return SATOSHI_ADDRESSES; },
};
