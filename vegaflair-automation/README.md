# VEGAFLAIR Smart Client Intelligence & Automation System

Mobile-first, local-first prototype of the VEGAFLAIR Smart Client Intelligence & Automation architecture. Built as a reusable, isolated Cloudflare Workers + D1 + TypeScript system that leaves the existing VEGAFLAIR marketing website and independent Shopify storefront completely untouched.

## Quick Start (One Command)

```bash
cd vegaflair-automation
npm install
npm run dev
```

Open:
- **Customer Portal:** `http://127.0.0.1:8787/`
- **Owner Atelier:** `http://127.0.0.1:8787/owner` (Prototype passcode: `vegaflair-owner-2026`)
- **Scoped Mobile QR Upload:** `http://127.0.0.1:8787/mobile-upload?token=...` (generated inside Upload Documents)
- **System Health & Integration Status:** `http://127.0.0.1:8787/api/health`

## Validation Commands

```bash
npm run typecheck   # Strict TypeScript static check (Cloudflare Workers types)
npm test            # Automated business-rule & security test suite
npm run dev:wrangler # Run directly on Cloudflare Wrangler local runtime (port 8787)
```

## Architecture Highlights

- **Shared Identity & Data Layer (`migrations/0001–0002`, `src/services/identity.ts`)**: Permanent Client IDs (`VGF-C-XXXXX`) distinct from Order IDs (`VGF-O-YYYY-XXXX`), Nigerian phone normalization, existing-client claiming with atomic ownership verification, shared household phone support, and anti-enumeration protection.
- **Workflow A — Official WhatsApp Automation (`src/services/whatsapp.ts`)**: Meta GET verification, raw-body HMAC-SHA256 signature verification, durable webhook inbox with SHA-256 + message-ID deduplication, deterministic consultation-to-order state machine, click vs. verified conversation separation, and appointment/fitting workflow.
- **Workflow B — Independent Shopify Storefront Pipeline (`src/services/shopify.ts`)**: HMAC-SHA256 webhook verification (`orders/create`, `orders/updated`), delivery deduplication, cautious customer matching with unresolved-review queue, preserved native Shopify references, and strict exclusion of all payment fields.
- **Mobile-First Document Intelligence & QR Transfer (`src/services/documents.ts`)**: Native phone camera & multi-file upload, first-party expiring scoped QR sessions (using MIT `qrcode`; `@tokshare/pick` rejected during privacy audit due to third-party relay), structured measurement extraction with unit preservation & uncertainty highlighting, mandatory human review, and versioned measurement history.
- **Nine-Section Company Register & Cold Backup (`src/services/sheets.ts`, `src/services/backup.ts`, `src/services/attribution.ts`)**: Durable sync outbox projecting all 9 sections (`Clients`, `Measurements`, `Orders`, `Leads`, `Fittings`, `Client Preferences`, `Appointments`, `Communication`, `Dashboard` — zero Payments tab), outage simulation & idempotent retry, truthful conversion funnels, and AES-256-GCM encrypted cold backup snapshots with SHA-256 verification and RBAC-protected restoration.
