const { Level } = require("level");
const path = require("path");
const defaultLogger = require("../utils/logger");
const { walletHopIndexKey } = require("./walletIndexKeys");

function boundedCacheBytes(value) {
  const parsed = Number.parseInt(value, 10);
  const megabytes = Number.isInteger(parsed)
    ? Math.min(Math.max(parsed, 16), 512)
    : 128;
  return megabytes * 1024 * 1024;
}

function boundedBlockBytes(value) {
  const text = value == null ? "" : String(value).trim();
  if (!/^-?\d+$/.test(text)) {
    return 32 * 1024;
  }
  const kilobytes = Math.min(Math.max(Number.parseInt(text, 10), 4), 64);
  return kilobytes * 1024;
}

class DatabaseService {
  constructor(options = {}) {
    this.db = null;
    this.opening = null;
    this.writeQueue = Promise.resolve();
    this.walletRevision = 0;
    this.dbPath =
      options.dbPath ||
      process.env.DB_PATH ||
      path.join(__dirname, "../../data");
    this.environment = options.environment || process.env;
    this.databaseOptions = {
      valueEncoding: "json",
      createIfMissing: true,
      cacheSize: boundedCacheBytes(this.environment.LEVELDB_CACHE_MB),
      blockSize: boundedBlockBytes(this.environment.LEVELDB_BLOCK_KB),
    };
    this.createDatabase =
      options.createDatabase ||
      ((dbPath, databaseOptions) => new Level(dbPath, databaseOptions));
    this.ensureDirectory =
      options.ensureDirectory ||
      ((dbPath) => {
        const fs = require("fs");
        if (!fs.existsSync(dbPath)) {
          fs.mkdirSync(dbPath, { recursive: true });
        }
      });
    this.logger = options.logger || defaultLogger;
  }

  withWriteLock(work) {
    const pending = this.writeQueue.then(work);
    this.writeQueue = pending.catch(() => {});
    return pending;
  }

  async init() {
    if (this.db?.status === "open") {
      return this.db;
    }

    if (this.opening) {
      return this.opening;
    }

    this.opening = (async () => {
      this.ensureDirectory(this.dbPath);
      if (!this.db || this.db.status === "closed") {
        this.db = this.createDatabase(this.dbPath, this.databaseOptions);
      }
      if (this.db.status !== "open") await this.db.open();
      this.logger.info(`Database initialized at: ${this.dbPath}`);
      return this.db;
    })();

    // Clear only after assignment, including when directory setup threw synchronously.
    try {
      return await this.opening;
    } catch (error) {
      this.db = null;
      throw error;
    } finally {
      this.opening = null;
    }
  }

  async close() {
    if (this.opening) {
      await this.opening;
    }
    if (this.db) {
      await this.db.close();
      this.db = null;
    }
  }

  async getTaintedInfo(address) {
    try {
      return await this.db.get(`a:${address}`);
    } catch (err) {
      if (err.code === "LEVEL_NOT_FOUND") {
        return null;
      }
      throw err;
    }
  }

  async updateTaintedInfo(address, taintedInfo) {
    return this.withWriteLock(async () => {
      const db = await this.init();
      const previous = await this.getTaintedInfo(address);
      const batch = db.batch();
      if (previous && previous.d !== taintedInfo.d) {
        batch.del(walletHopIndexKey(address, previous.d));
      }
      batch.put(`a:${address}`, taintedInfo);
      batch.put(walletHopIndexKey(address, taintedInfo.d), 1);
      this.walletRevision++;
      await batch.write();
    });
  }

  async getLiveOutpoint(outpoint) {
    try {
      return await this.db.get(`u:${outpoint}`);
    } catch (err) {
      if (err.code === "LEVEL_NOT_FOUND") {
        return null;
      }
      throw err;
    }
  }
}

const { configuredDatabase, selectDatabase } = require("./windowSync");
const dbPath = configuredDatabase(process.env);
const isolated = process.env.SYNC_ENGINE === "window-v2";
function validateDirectory(dir) {
  // Legacy consumers can supply a path on the service. Check the actual
  // directory that will be opened, not just the original default.
  const env = isolated ? process.env : { DB_PATH: dir };
  if (selectDatabase(env) !== dir) throw new Error("Database path changed");
}
module.exports = new DatabaseService({
  dbPath,
  ensureDirectory(dir) {
    // Filesystem checks belong inside the retryable single-flight open, not
    // at require() time. Check both before mkdir and before LevelDB recovery.
    const fs = require("node:fs");
    validateDirectory(dir);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    validateDirectory(dir);
    if (isolated && !fs.readdirSync(dir).length) {
      fs.writeFileSync(path.join(dir, "TBS-V2"), "window-v2\n", { flag: "wx", mode: 0o600 });
    }
  },
});
module.exports.DatabaseService = DatabaseService;
