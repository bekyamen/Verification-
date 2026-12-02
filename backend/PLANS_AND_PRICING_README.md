# Plans, Usage Limits & Top-Up Configuration

This guide explains how to configure subscription plans, top-up packs, billing accounts, and admin tools in CheckFlow ET (Paycheck).

## 1. Plans & Top-Up Defaults

| Plan | Monthly Limit | 1 Month | 3 Months | 1 Year |
| --- | --- | --- | --- | --- |
| `FREE` | 15 verifications/month | 0 ETB | — | — |
| `LITE` | 200 verifications/month | 150 ETB | — | — |
| `BASIC` | 400 verifications/month | 250 ETB | 675 ETB | 2,400 ETB |
| `BUSINESS` | 1,000 verifications/month | 500 ETB | 1,350 ETB | 4,800 ETB |

Top-up packs (minimum 250 ETB):
- `PACK_250`: 250 ETB = 330 verifications
- `PACK_500`: 500 ETB = 700 verifications
- `PACK_1000`: 1,000 ETB = 1,450 verifications

## 2. Environment Variables (`backend/.env`)

```env
# Plan Limits & Prices (ETB)
PLAN_FREE_LIMIT=15
PLAN_LITE_LIMIT=200
PLAN_LITE_PRICE_1M=150

PLAN_BASIC_LIMIT=400
PLAN_BASIC_PRICE_1M=250
PLAN_BASIC_PRICE_3M=675
PLAN_BASIC_PRICE_12M=2400

PLAN_BUSINESS_LIMIT=1000
PLAN_BUSINESS_PRICE_1M=500
PLAN_BUSINESS_PRICE_3M=1350
PLAN_BUSINESS_PRICE_12M=4800

# Top-Up Packs (ETB + Verifications) & Expiry (6 or 12 months)
TOPUP_MIN_PRICE_ETB=250
TOPUP_250_PRICE_ETB=250
TOPUP_250_VERIFICATIONS=330
TOPUP_500_PRICE_ETB=500
TOPUP_500_VERIFICATIONS=700
TOPUP_1000_PRICE_ETB=1000
TOPUP_1000_VERIFICATIONS=1450
TOPUP_EXPIRY_MONTHS=6

# Subscription Monthly Rollover ("true" | "false", default "false")
ALLOW_SUBSCRIPTION_ROLLOVER=false

# Platform Receiving Accounts for Plan & Top-Up Payments
BILLING_CBE_ACCOUNT=1000XXXXXXXXX
BILLING_CBE_HOLDER=Paycheck Billing
BILLING_TELEBIRR_ACCOUNT=09XXXXXXXX
BILLING_TELEBIRR_HOLDER=Paycheck Billing

# Internal Server-Only Cost Tracking (NEVER sent to clients or bot messages)
INTERNAL_PAYPROOF_COST_ETB=0
INTERNAL_CBE_COST_ETB=0
INTERNAL_INFRA_COST_ETB=0

# Admin Tools Authorization
ADMIN_API_KEY=replace-with-strong-secret
ADMIN_TELEGRAM_IDS=123456789
ADMIN_PHONES=+251911000000

# Manual Payment Verification & Anti-Abuse Limits
PAYMENT_MAX_AGE_HOURS=24
PAYMENT_MAX_FAILED_ATTEMPTS_PER_HOUR=5
PAYMENT_PENDING_MAX_RETRIES=3
PAYMENT_PENDING_RETRY_MS=120000
```

## 3. Price Visibility Guarantee
- `GET /api/billing/catalog` and `GET /api/billing/balance` never expose per-verification unit prices or `INTERNAL_*` cost variables.
- Balances are always returned and displayed as **verifications left**.
- Plans and packs are always displayed as **price + number of verifications** only.

## 4. Manual Submission + Automatic Payment Verification
- `POST /api/billing/intent` starts a timestamped checkout session and returns platform receiving accounts.
- `POST /api/billing/pay` (and Telegram `/buy` / `/pay`) accepts either a transaction reference or pasted confirmation SMS text, tries the alternate provider's parser once if mismatched, checks provider completion status, exact receiver match, recency (`PAYMENT_MAX_AGE_HOURS`), post-intent timing, and unique `(provider, txnReference)`.
- Handles underpayment (multi-reference completion), overpayment (logged for admin), upstream timeouts (`PENDING` + automatic background retry + escalation after `PAYMENT_PENDING_MAX_RETRIES`), duplicate claims across users, and `5` failed attempts/hour rate limit.
- Admin review endpoints (`GET /api/admin/billing/payments`, `POST /api/admin/billing/payments/:id/approve|reject|refund`) and bot commands (`/admin_payments`, `/admin_approve`, `/admin_reject`, `/admin_refund`) mask account/phone numbers.

## 5. Database Migration
Run Prisma migration before starting the server:
```bash
cd backend
npx prisma migrate deploy
```
