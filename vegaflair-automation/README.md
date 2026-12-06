# VEGAFLAIR Smart Client Intelligence & Automation System

Mobile-first, local-first prototype of the VEGAFLAIR Smart Client Intelligence & Automation architecture. Built as a reusable, isolated Cloudflare Workers + D1 + TypeScript system that leaves the existing VEGAFLAIR marketing website and independent Shopify storefront completely untouched.

## Quick Start (One Command)

```bash
cd vegaflair-automation
npm install
npm run dev
```

Open:
- **Customer Portal:** `http://127.0.0.1:8787/` (or `http://<your-lan-ip>:8787/`)
- **Owner Atelier:** `http://127.0.0.1:8787/owner` (Simulated local prototype passcode only: `vegaflair-owner-2026` — strictly blocked outside local simulated mode)
- **Scoped Mobile QR Upload:** `http://<your-lan-ip-or-public-url>:8787/mobile-upload?token=...` (generated inside Upload Documents; `localhost`/`127.0.0.1` origins are blocked so separate phones can open the QR link)
- **System Health & Integration Status:** `http://127.0.0.1:8787/api/health`

## Validation Commands

```bash
npm run typecheck   # Strict TypeScript static check (Cloudflare Workers types)
npm test            # Automated business-rule, photo OCR, QR & security test suite
npm run dev:wrangler # Run directly on Cloudflare Wrangler local runtime (port 8787)
```

## Implemented Local Services vs. Simulated Adapters

- **Running Locally:** Local SQLite D1-compatible database + SQL migrations, HMAC-SHA256 webhook signature verification, local offline Tesseract.js WASM photo OCR (`@tesseract.js-data/eng`, verified on printed/clean measurement cards; cursive handwriting not guaranteed — mandatory human review enforced), first-party expiring non-loopback QR upload sessions, and AES-256-GCM cold backup encryption/verification.
- **Simulated Adapters (Not Connected to Live Services):** Meta WhatsApp Cloud API delivery, Shopify live storefront webhooks, Google Sheets API v4 (projected into local D1 `sheets_projection`), and Cloudflare R2 bucket (stored in local `.local-data/r2-backups`).

## Architecture Highlights

- **Shared Identity & Data Layer (`migrations/0001–0002`, `src/services/identity.ts`)**: Permanent Client IDs (`VGF-C-XXXXX`) distinct from Order IDs (`VGF-O-YYYY-XXXX`), Nigerian phone normalization, existing-client claiming with atomic ownership verification, shared household phone support, and anti-enumeration protection.
- **Workflow A — Official WhatsApp Automation (`src/services/whatsapp.ts`)**: Meta GET verification, raw-body HMAC-SHA256 signature verification, durable webhook inbox with SHA-256 + message-ID deduplication, deterministic consultation-to-order state machine, click vs. verified conversation separation, and appointment/fitting workflow.
- **Workflow B — Independent Shopify Storefront Pipeline (`src/services/shopify.ts`)**: HMAC-SHA256 webhook verification (`orders/create`, `orders/updated`), delivery deduplication, cautious customer matching with unresolved-review queue, preserved native Shopify references, and strict exclusion of all payment fields.
- **Mobile-First Document Intelligence & QR Transfer (`src/services/documents.ts`)**: Native phone camera & multi-file upload, first-party expiring scoped QR sessions (using MIT `qrcode`; `@tokshare/pick` rejected during privacy audit due to third-party relay), structured measurement extraction with unit preservation & uncertainty highlighting, mandatory human review, and versioned measurement history.
- **Nine-Section Company Register & Cold Backup (`src/services/sheets.ts`, `src/services/backup.ts`, `src/services/attribution.ts`)**: Durable sync outbox projecting all 9 sections (`Clients`, `Measurements`, `Orders`, `Leads`, `Fittings`, `Client Preferences`, `Appointments`, `Communication`, `Dashboard` — zero Payments tab), outage simulation & idempotent retry, truthful conversion funnels, and AES-256-GCM encrypted cold backup snapshots with SHA-256 verification and RBAC-protected restoration.
