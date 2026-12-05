# Local Fineract

A local Apache Fineract 1.16.1 stack for development and trials. Not for production.

| Service | Address |
|---|---|
| Fineract API | http://localhost:8080/fineract-provider/api/v1 |
| Mifos admin console | http://localhost:4200 |
| Default login | `mifos` / `password` |

Fineract keeps its own MySQL database inside Docker, with no host port, so it does not
clash with the Pangea Pay database on 3306.

## Start

Requires Docker with at least 4 CPUs and 6 GB of memory (with Colima:
`colima start --cpu 4 --memory 6`).

```bash
infra/fineract/fetch-release.sh                      # download and verify the release WAR and MySQL driver
docker compose -f infra/fineract/docker-compose.yml up -d
```

The first start creates the Fineract schema and takes two to three minutes. Fineract is ready when
`curl http://localhost:8080/fineract-provider/actuator/health` returns `{"status":"UP"}`.

Apache publishes no 1.16.1 Docker image, so the release WAR runs in Tomcat, as in Apache's own
`docker-compose-war-test.yml`.

## Configure a tenant for wallets

```bash
python3 infra/fineract/bootstrap.py
```

This enables GBP, EUR and USD, and creates a small chart of accounts, the transfer mapping, three
payment types and a zero-interest wallet product per currency. It is safe to run again. It prints
the `FINERACT_*` settings the apps need. Set `FINERACT_TENANT` to configure a tenant other than
`default`, and `WALLET_CURRENCIES` to change the currencies.

Accounting is cash based:

| Movement | Debit | Credit |
|---|---|---|
| Wallet funding | 10100 Client money held at bank | 20100 Customer wallet balances |
| Payout | 20100 Customer wallet balances | 10100 Client money held at bank |
| Payment fee | 20100 Customer wallet balances | 40100 Payment fee income |
| Wallet-to-wallet transfer | 20100 (sender) | 20200 Transfers in suspense, then 20100 (recipient) |

## End-to-end trial

With the Pangea Pay database running and the settings from `bootstrap.py` exported:

```bash
FINERACT_USERNAME=mifos FINERACT_PASSWORD=password pnpm --filter @pangea/ledger trial
```

The trial creates a separate "Fineract Trial" tenant in the Pangea Pay database and checks wallet
opening, funding, reserve, settlement, release, an overdraw refusal, a transfer and retries of each.

## Stop or reset

```bash
docker compose -f infra/fineract/docker-compose.yml down        # stop, keep data
docker compose -f infra/fineract/docker-compose.yml down -v     # stop and delete all Fineract data
```
