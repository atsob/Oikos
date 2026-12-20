#!/usr/bin/env bash
# Rebuild the public demo from scratch: fresh database, made-up household, today's dates. Run nightly (oikos-demo-reset.timer).
#
#   reset.sh [LIVE_DB_CONTAINER]     (default: postgres-db-1)
#
# The only thing read from the real Oikos is public market data: closing prices of the demo's four securities and the
# USD/EUR rate (seed/prices.csv), and the two ETFs' published breakdown — asset mix, sectors, countries, Morningstar style —
# for Portfolio X-Ray (seed/funds.json; no manual overrides). Nothing else crosses over: the demo has its own database and network.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
LIVE_DB="${1:-postgres-db-1}"
TICKERS="'VWCE.DE','EUNL.DE','AAPL','MSFT'"

# First run: a random password for the demo's own database, kept only in .env (never printed).
if [ ! -f .env ]; then
  umask 077
  printf 'DB_PASSWORD=%s\n' "$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)" > .env
fi

# 1. Public prices from the live database (read-only query): ticker,date,close and FX:USD,date,rate.
mkdir -p seed
docker exec -i "$LIVE_DB" sh -c 'psql -U "$POSTGRES_USER" -d Oikos -v ON_ERROR_STOP=1 -Atq' > seed/prices.csv.new <<SQL
\copy (SELECT s.Ticker, hp.Date, hp.Close FROM Historical_Prices hp JOIN Securities s USING (Securities_Id) WHERE s.Ticker IN ($TICKERS) AND hp.Date >= CURRENT_DATE - INTERVAL '40 months' UNION ALL SELECT 'FX:USD', f.Date, f.FX_Rate FROM Historical_FX f JOIN Currencies a ON a.Currencies_Id = f.Currencies_Id_1 JOIN Currencies b ON b.Currencies_Id = f.Currencies_Id_2 WHERE a.Currencies_ShortName = 'USD' AND b.Currencies_ShortName = 'EUR' AND f.Date >= CURRENT_DATE - INTERVAL '40 months') TO STDOUT WITH CSV
SQL
[ "$(wc -l < seed/prices.csv.new)" -gt 1000 ] || { echo "too few prices exported, demo left as it was"; rm -f seed/prices.csv.new; exit 1; }
mv seed/prices.csv.new seed/prices.csv
chmod 644 seed/prices.csv

# 1b. The ETFs' published breakdown (optional: if it fails, the demo's X-Ray shows the funds as uncovered).
FUND_COLS="asset_cash_pct, asset_stock_pct, asset_bond_pct, asset_preferred_pct, asset_convertible_pct, asset_other_pct, sector_weightings,
  category_name, fund_family, legal_type, expense_ratio_pct, category_avg_expense_ratio_pct, total_net_assets, bond_ratings, equity_pe,
  equity_pb, equity_ps, equity_pcf, equity_median_market_cap, morningstar_style_box, morningstar_category, morningstar_broad_category,
  morningstar_portfolio_date"
if docker exec -i "$LIVE_DB" sh -c 'psql -U "$POSTGRES_USER" -d Oikos -v ON_ERROR_STOP=1 -Atq' > seed/funds.json.new <<SQL
SELECT COALESCE(json_agg(f), '[]') FROM (
  SELECT s.Ticker AS ticker, $FUND_COLS,
         (SELECT json_agg(json_build_object('kind', e.Kind, 'country', e.Country, 'weight_pct', e.Weight_Pct, 'source', e.Source,
                                            'as_of', e.As_Of, 'origin', e.Origin))
            FROM Fund_Country_Exposure e WHERE e.Securities_Id = fc.Securities_Id) AS countries
  FROM Fund_Composition fc JOIN Securities s USING (Securities_Id)
  WHERE s.Ticker IN ('VWCE.DE','EUNL.DE')) f
SQL
then mv seed/funds.json.new seed/funds.json; chmod 644 seed/funds.json
else echo "fund breakdown not exported, the demo goes on without it"; rm -f seed/funds.json.new; fi

# 2. A fresh database: this project's own volume only (compose project "oikos-demo").
# With tunnel.env (the Cloudflare tunnel's token, written by the owner) the demo is public: the tunnel is part of the stack.
PROFILE=(); [ -f tunnel.env ] && PROFILE=(--profile public)
docker compose "${PROFILE[@]}" down -v --remove-orphans
[ -n "${IMAGE_NAME:-}" ] || docker compose "${PROFILE[@]}" pull -q || true   # IMAGE_NAME set: a local test image, nothing to pull
docker compose "${PROFILE[@]}" up -d

# 3. Wait for the app (it creates the schema and the reference data on first start), then the household.
for _ in $(seq 1 60); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' oikos-demo-app 2>/dev/null)" = healthy ] && break
  sleep 5
done
docker exec oikos-demo-app python scripts/demo/seed_demo.py /seed/prices.csv
echo "demo reset $(date -Is)"
