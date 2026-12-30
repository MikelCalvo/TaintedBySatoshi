# 🫟 Tainted By Satoshi

![Tainted By Satoshi](docs/images/landing_screenshot.png)

Explore Bitcoin addresses reached by outgoing payments from a set of addresses associated with Satoshi Nakamoto. Results reflect the scanned part of the chain, not proof of ownership.

**Try it live:** [TaintedBySatoshi.com](https://taintedbysatoshi.com)

## Features

- Browse marked addresses and their lowest recorded hop counts
- Distinguish verified spends, legacy address summaries and unavailable paths
- Track live marked outputs and index addresses by hop count
- Uses verified Patoshi pattern analysis (21,953 blocks)
- Privacy-respecting analytics (no cookies, anonymous data)
- Background blockchain synchronization from genesis

## Upgrading to 1.2.0

Read the [release notes and storage checklist](docs/RELEASE_1.2.0.md) before starting the backend. The database from the 1.1.0 tag needs a fresh scan in a **different directory**. Existing default-scanner installations already on schema 4 can resume. The experimental window scanner is off by default.

## Quick Start

### Prerequisites

- Node.js 24.19.0 LTS or newer Node 24 release
- Bitcoin Core v22+ with `txindex=1` enabled
- Fast local disk for the taint database (NAS/CIFS is supported but slower)

### Installation

```bash
git clone https://github.com/MikelCalvo/TaintedBySatoshi.git
cd TaintedBySatoshi

# Install dependencies
cd backend && npm ci
cd ../frontend && npm ci
```

### Configuration

**Backend** (`backend/.env`):
```env
PORT=3001
BITCOIN_RPC_HOST=localhost
BITCOIN_RPC_PORT=8332
BITCOIN_RPC_USER=your_username
BITCOIN_RPC_PASS=your_password
DB_PATH=./data/satoshi-transactions
```

**Frontend** (`frontend/.env`):
```env
NEXT_PUBLIC_API_URL=http://localhost:3001
```

### Run Development

```bash
# Terminal 1: Backend
cd backend && npm run dev

# Terminal 2: Frontend
cd frontend && npm run dev
```

Access at http://localhost:3000

### Initialize Database

The first backend start extracts ~22,000 Patoshi addresses if needed, then scans from genesis. Schema version 4 stores live tainted UTXOs (`u:txid:vout`) and one compact hop record per wallet (`a:address`). Keep incompatible databases intact. Use a separate empty path for a rescan. The [window scanner](docs/WINDOW_SCANNER.md) is opt-in and requires its own database.

```bash
cd backend
npm run update-satoshi-data   # extracts Patoshi addresses only
npm run dev                   # starts the live UTXO scan
```

## Production

Use PM2 for production deployment:

```bash
# From root directory
npm run install:all
npm run build:frontend
npm run pm2:start
```

The backend auto-syncs new blocks in the background.

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for full production setup.

## API

### `GET /api/check/:address`

Return the minimum observed hop count from a seed address. For connected non-seed addresses, `pathStatus` is `verified`, `summary` or `unavailable`.

**Response:**
```json
{
  "isConnected": true,
  "isSatoshiAddress": false,
  "degree": 1,
  "hops": 1,
  "pathStatus": "summary",
  "origin": "1A1z...",
  "connectionPath": [
    {"from": "1A1z...", "to": "1BvB...", "txHash": "abc123...", "amount": 50, "hops": 1}
  ],
  "transactions": [{"hash": "abc123...", "amount": 50}]
}
```

### Other Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /api/wallets` | Paginated list of tainted wallets and hop counts |
| `GET /api/sync-status` | Blockchain sync progress |
| `GET /api/health` | Health check |
| `GET /api/analytics/stats` | Public usage statistics |

## Documentation

- [Development Guide](docs/DEVELOPMENT.md) - Scripts, debugging, local setup
- [Deployment Guide](docs/DEPLOYMENT.md) - PM2, production, monitoring
- [Configuration Reference](docs/CONFIGURATION.md) - All environment variables
- [Patoshi Analysis](docs/PATOSHI.md) - Technical background on Satoshi identification

## Tech Stack

| Component | Technology |
|-----------|------------|
| Frontend | Next.js 16, Material UI 9, React 19 |
| Backend | Express.js, LevelDB |
| Bitcoin | bitcoinjs-lib, Bitcoin Core RPC |
| Process Manager | PM2 |

## Notes

- A clean payment to a seed marks that output, not the sender or its other outputs. A marked input propagates to all spendable outputs.
- Supports all address types (P2PKH, P2SH, SegWit)
- Spent tainted outputs are deleted. The pilot also retains compact input choices for later spend verification.

## Contributing

1. Fork the repository
2. Create feature branch (`git checkout -b feature/amazing`)
3. Commit changes
4. Push and open PR

## License

[ISC](LICENSE.md)
