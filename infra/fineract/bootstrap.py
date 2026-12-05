#!/usr/bin/env python3
"""Configure a Fineract tenant for Pangea Pay wallets.

Creates, if missing: enabled currencies, a small chart of accounts, payment types,
and one zero-interest savings product per currency with cash-based accounting.
Safe to run more than once. Prints the FINERACT_* settings for the apps.

  python3 infra/fineract/bootstrap.py                      # local trial defaults
  FINERACT_TENANT=dvive python3 infra/fineract/bootstrap.py

Environment: FINERACT_BASE_URL, FINERACT_USERNAME, FINERACT_PASSWORD,
FINERACT_TENANT, WALLET_CURRENCIES (comma-separated, default GBP,EUR,USD).
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.request

BASE_URL = os.environ.get("FINERACT_BASE_URL", "http://localhost:8080/fineract-provider/api/v1").rstrip("/")
USERNAME = os.environ.get("FINERACT_USERNAME", "mifos")
PASSWORD = os.environ.get("FINERACT_PASSWORD", "password")
TENANT = os.environ.get("FINERACT_TENANT", "default")
CURRENCIES = [c.strip().upper() for c in os.environ.get("WALLET_CURRENCIES", "GBP,EUR,USD").split(",") if c.strip()]

AUTH = base64.b64encode(f"{USERNAME}:{PASSWORD}".encode()).decode()

# GL code -> (name, type, key). Types: 1 asset, 2 liability, 4 income, 5 expense.
GL_ACCOUNTS = {
    "10100": ("Client money held at bank", 1, "bank"),
    "10200": ("Overdraft portfolio (unused)", 1, "overdraft"),
    "20100": ("Customer wallet balances", 2, "wallets"),
    "20200": ("Transfers in suspense", 2, "suspense"),
    "40100": ("Payment fee income", 4, "fees"),
    "40200": ("Penalty income", 4, "penalties"),
    "40300": ("Overdraft interest income (unused)", 4, "overdraft_interest"),
    "50100": ("Interest paid on wallets (unused)", 5, "interest_expense"),
    "50200": ("Write-offs", 5, "write_off"),
}

PAYMENT_TYPES = {
    "deposit": "Pangea wallet funding",
    "withdrawal": "Pangea payout",
    "fee": "Pangea payment fee",
}


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE_URL + path, data=data, method=method, headers={
        "Authorization": f"Basic {AUTH}",
        "Fineract-Platform-TenantId": TENANT,
        "Content-Type": "application/json",
        "Accept": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as err:
        sys.exit(f"{method} {path} failed with {err.code}: {err.read().decode()[:2000]}")


def ensure_currencies():
    current = call("GET", "/currencies")
    selected = {c["code"] for c in current["selectedCurrencyOptions"]}
    wanted = selected | set(CURRENCIES)
    if wanted != selected:
        call("PUT", "/currencies", {"currencies": sorted(wanted)})


def ensure_gl_accounts():
    existing = {a["glCode"]: a["id"] for a in call("GET", "/glaccounts")}
    ids = {}
    for code, (name, gl_type, key) in GL_ACCOUNTS.items():
        if code not in existing:
            existing[code] = call("POST", "/glaccounts", {
                "name": name, "glCode": code, "type": gl_type, "usage": 1,
                "manualEntriesAllowed": True, "description": name,
            })["resourceId"]
        ids[key] = existing[code]
    return ids


def ensure_payment_types():
    existing = {p["name"]: p["id"] for p in call("GET", "/paymenttypes")}
    ids = {}
    for key, name in PAYMENT_TYPES.items():
        if name not in existing:
            existing[name] = call("POST", "/paymenttypes", {
                "name": name, "description": name, "isCashPayment": False, "position": 10,
            })["resourceId"]
        ids[key] = existing[name]
    return ids


def ensure_products(gl, payment_types):
    existing = {p["name"]: p["id"] for p in call("GET", "/savingsproducts")}
    ids = {}
    for currency in CURRENCIES:
        name = f"Pangea Wallet {currency}"
        if name not in existing:
            existing[name] = call("POST", "/savingsproducts", {
                "name": name,
                "shortName": f"W{currency}",
                "description": f"Pangea Pay customer wallet in {currency}. No interest, no overdraft.",
                "currencyCode": currency,
                "digitsAfterDecimal": 2,
                "inMultiplesOf": 0,
                "locale": "en",
                "nominalAnnualInterestRate": 0,
                "interestCompoundingPeriodType": 1,
                "interestPostingPeriodType": 4,
                "interestCalculationType": 1,
                "interestCalculationDaysInYearType": 365,
                "withdrawalFeeForTransfers": False,
                "enforceMinRequiredBalance": False,
                "allowOverdraft": False,
                "withHoldTax": False,
                "isDormancyTrackingActive": False,
                "accountingRule": 2,
                "savingsReferenceAccountId": gl["bank"],
                "savingsControlAccountId": gl["wallets"],
                "transfersInSuspenseAccountId": gl["suspense"],
                "interestOnSavingsAccountId": gl["interest_expense"],
                "incomeFromFeeAccountId": gl["fees"],
                "incomeFromPenaltyAccountId": gl["penalties"],
                "overdraftPortfolioControlId": gl["overdraft"],
                "incomeFromInterestId": gl["overdraft_interest"],
                "writeOffAccountId": gl["write_off"],
                # Fee withdrawals credit fee income instead of the bank account.
                "paymentChannelToFundSourceMappings": [
                    {"paymentTypeId": payment_types["fee"], "fundSourceAccountId": gl["fees"]},
                ],
            })["resourceId"]
        ids[currency] = existing[name]
    return ids


LIABILITY_TRANSFER = 200  # Fineract financial activity used for savings-to-savings transfers.


def ensure_transfer_mapping(gl):
    mapped = {m["financialActivityData"]["id"] for m in call("GET", "/financialactivityaccounts")}
    if LIABILITY_TRANSFER not in mapped:
        call("POST", "/financialactivityaccounts", {
            "financialActivityId": LIABILITY_TRANSFER, "glAccountId": gl["suspense"],
        })


def main():
    ensure_currencies()
    gl = ensure_gl_accounts()
    ensure_transfer_mapping(gl)
    payment_types = ensure_payment_types()
    products = ensure_products(gl, payment_types)
    office_id = call("GET", "/offices")[0]["id"]
    legal_forms = call("GET", "/clients/template").get("clientLegalFormOptions", [])
    person = next((f["id"] for f in legal_forms if f.get("code") == "legalFormType.person"), 1)

    print(f"# Fineract tenant '{TENANT}' is ready. Settings for the apps:")
    print(f"FINERACT_BASE_URL={BASE_URL}")
    print(f"FINERACT_OFFICE_ID={office_id}")
    print(f"FINERACT_LEGAL_FORM_ID={person}")
    print(f"FINERACT_SAVINGS_PRODUCTS='{json.dumps(products, separators=(',', ':'))}'")
    print(f"FINERACT_PAYMENT_TYPE_DEPOSIT={payment_types['deposit']}")
    print(f"FINERACT_PAYMENT_TYPE_WITHDRAWAL={payment_types['withdrawal']}")
    print(f"FINERACT_PAYMENT_TYPE_FEE={payment_types['fee']}")


if __name__ == "__main__":
    main()
