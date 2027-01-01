-- =============================================================================
-- Oikos Personal Finance — PostgreSQL Schema
-- =============================================================================
-- Run on a fresh database to create the complete schema from scratch.
-- All object definitions are idempotent (IF NOT EXISTS / OR REPLACE).
-- For migrating an existing database see the "Migration notes" comments.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS vector;

-- =============================================================================
-- ENUM TYPES
-- =============================================================================

CREATE TYPE Institutions_Type AS ENUM (
    'Bank', 'Credit Union', 'Insurance', 'Pension Fund',
    'Broker', 'Crypto Exchange', 'Internal', 'Other'
);

CREATE TYPE Accounts_Type AS ENUM (
    'Cash', 'Checking', 'Savings', 'Credit Card',
    'Brokerage', 'Pension', 'Other Investment', 'Margin',
    'Loan', 'Real Estate', 'Vehicle', 'Asset', 'Liability', 'Other'
);

-- Migration: ALTER TYPE Securities_Type ADD VALUE IF NOT EXISTS 'CFD';
--            ALTER TYPE Securities_Type ADD VALUE IF NOT EXISTS 'Closed-End Fund';
CREATE TYPE Securities_Type AS ENUM (
    'Stock', 'ETF', 'Bond', 'Mutual Fund', 'Crypto',
    'Option', 'Commodity', 'PF_Unit', 'CD', 'Emp. Stock Opt.',
    'FX Spot', 'Market Index', 'CFD', 'Closed-End Fund', 'Other'
);

CREATE TYPE Categories_Type AS ENUM (
    'Income', 'Expense', 'Transfer', 'Trading',
    'Investment', 'Dividend', 'Interest', 'Tax', 'Fee'
);

CREATE TYPE Investments_Action AS ENUM (
    'Buy', 'Sell', 'Dividend', 'Reinvest', 'Split',
    'ShrIn', 'ShrOut', 'IntInc', 'CashIn', 'CashOut',
    'Grant', 'Vest', 'Exercise', 'Expire', 'MiscExp', 'MiscInc', 'RtrnCap'
);

-- Migration 001: CREATE TYPE then ALTER TABLE (see database/migrations/001_instrument_type_enum.sql)
-- Note: the live type is named "instrument_type" (not "Investments_Instrument_Type" as the
-- migration file's older draft has it) — kept in sync here for a faithful fresh-install schema.
CREATE TYPE instrument_type AS ENUM (
    'Stock', 'ETF', 'Bond', 'CFD', 'CEF', 'CFDOnETF', 'CFDOnStock',
    'CFDOnIndex', 'CFDOnFutures', 'CFDOnFund', 'Fund', 'Option', 'Other', 'FX Spot'
);

CREATE SEQUENCE IF NOT EXISTS transfers_id_seq START 1 INCREMENT 1;


-- =============================================================================
-- LOOKUP / REFERENCE TABLES
-- =============================================================================

-- Tax category rules (must be created before Securities which references it)
CREATE TABLE IF NOT EXISTS Tax_Category_Rules (
    Tax_Category            VARCHAR(50)  PRIMARY KEY,
    Display_Name            VARCHAR(100) NOT NULL,
    Gains_Taxable           BOOLEAN      DEFAULT FALSE,
    Gains_Rate              NUMERIC(5,2),
    Gains_Tax_Code          VARCHAR(20),
    Gains_Tax_Code_Foreign  VARCHAR(20),
    Dividend_Tax_Code         VARCHAR(20),
    Dividend_Tax_Code_Foreign VARCHAR(20),
    Dividend_Local_Tax_Rate NUMERIC(5,2),
    Dividend_WHT_Creditable BOOLEAN      DEFAULT TRUE,
    Reinvest_Taxable        BOOLEAN      DEFAULT FALSE,
    Income_Tax_Rate         NUMERIC(5,2),
    Show_In_Capital_Gains   BOOLEAN      NOT NULL DEFAULT TRUE,
    Notes                   TEXT
);

INSERT INTO Tax_Category_Rules
    (Tax_Category, Display_Name,
     Gains_Taxable, Gains_Rate, Gains_Tax_Code,
     Dividend_Local_Tax_Rate, Dividend_WHT_Creditable, Reinvest_Taxable,
     Income_Tax_Rate, Notes)
VALUES
    ('Local Listed',   'Local Listed Shares',   FALSE, NULL, '659 – 660', 5.00, TRUE,  FALSE, NULL, 'Listed shares on local exchange. Capital gains exempt for retail (<0.5% holding). Dividends taxed at 5% with foreign WHT credit.'),
    ('Foreign Listed', 'Foreign Listed Shares',  FALSE, NULL, NULL,      5.00, TRUE,  FALSE, NULL, 'Foreign shares under a tax treaty. Capital gains generally exempt. The dividend rate is the usual withholding at the source, the default when a dividend is entered; the Tax Return charges the home rate (Greece 5%) and credits the foreign tax against it.'),
    ('UCITS',          'UCITS EU Fund / ETF',    FALSE, NULL, NULL,      0.00, FALSE, FALSE, NULL, 'EU-domiciled UCITS funds. Both capital gains and reinvested dividends are exempt.'),
    ('Non-UCITS',      'Non-UCITS Fund / ETF',   TRUE,  15.00, NULL,     5.00, TRUE,  TRUE,  NULL, 'Non-UCITS funds and leveraged/inverse ETFs. Capital gains taxed at 15%, dividends at 5%.'),
    ('CD',             'Time Deposit / CD',      FALSE, NULL, NULL,      NULL, FALSE, FALSE, 15.00,'Interest income from time deposits and CDs taxed at 15% (withheld at source).'),
    ('Bond',           'Bond / Fixed Income',    FALSE, NULL, NULL,      NULL, FALSE, FALSE, 15.00,'Coupon interest taxed at 15%. Greece: interest on listed corporate bonds is 5% from 12 Apr 2025, which the Tax Return applies by payment date. Capital gains treatment depends on instrument.'),
    ('Crypto',         'Cryptocurrency',         TRUE,  15.00, NULL,     NULL, FALSE, TRUE,  15.00,'Capital gains taxed at 15%. Staking and other income taxed at 15% as income at receipt.'),
    ('Other',          'Other / Unclassified',   NULL,  NULL, NULL,      NULL, NULL,  NULL,  NULL, 'Review manually — tax treatment not determined.')
ON CONFLICT (Tax_Category) DO NOTHING;

-- Instrument type → effective tax category override
CREATE TABLE IF NOT EXISTS Instrument_Type_Tax_Override (
    Instrument_Type        VARCHAR(50) PRIMARY KEY,
    Tax_Category_Override  VARCHAR(50) REFERENCES Tax_Category_Rules(Tax_Category) ON DELETE SET NULL,
    Notes                  TEXT
);

INSERT INTO Instrument_Type_Tax_Override (Instrument_Type, Tax_Category_Override, Notes) VALUES
    ('Stock',         NULL,         'Use underlying security''s Tax_Category'),
    ('ETF',           NULL,         'Use underlying security''s Tax_Category'),
    ('Bond',          'Bond',       'Always bond tax rules regardless of security'),
    ('CFD',           'Non-UCITS',  'All CFDs are fully taxable'),
    ('CEF',           'Non-UCITS',  'Closed-end funds treated as Non-UCITS'),
    ('CFDOnETF',      'Non-UCITS',  'UCITS exemption does not apply to CFD wrappers'),
    ('CFDOnStock',    NULL,         'Use underlying security''s Tax_Category'),
    ('CFDOnIndex',    'Non-UCITS',  'Index CFDs fully taxable'),
    ('CFDOnFutures',  'Non-UCITS',  'Futures CFDs fully taxable'),
    ('CFDOnFund',     'Non-UCITS',  'Fund CFDs fully taxable'),
    ('Fund',          NULL,         'Use underlying security''s Tax_Category'),
    ('Option',        'Other',      'Options — review manually'),
    ('FX Spot',       'Other',      'Includes commodity/FX pairs traded as FX Spot on SAXO'),
    ('Other',         'Other',      'Review manually')
ON CONFLICT (Instrument_Type) DO NOTHING;

CREATE TABLE Currencies (
    Currencies_Id       SERIAL PRIMARY KEY,
    Currencies_ShortName CHAR(3) UNIQUE NOT NULL,   -- EUR, USD, GBP, BTC …
    Currencies_Name     VARCHAR(100) NOT NULL,
    Download_FX         BOOLEAN NOT NULL DEFAULT TRUE,  -- FALSE: the FX download skips it (a currency that no longer trades, e.g. CYP)
    embedding           vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_currencies_id         ON Currencies(Currencies_Id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_currencies_shortname  ON Currencies(Currencies_ShortName);


CREATE TABLE IF NOT EXISTS Credit_Ratings_LT (
    Credit_Ratings_LT_Id INTEGER PRIMARY KEY,
    Quality              VARCHAR(25) NOT NULL,
    Description          VARCHAR(25) NOT NULL,
    Moodys               VARCHAR(4) UNIQUE NOT NULL,
    S_P                  VARCHAR(4) UNIQUE NOT NULL,
    Fitch                VARCHAR(4) UNIQUE NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ratings_lt_id ON Credit_Ratings_LT(Credit_Ratings_LT_Id);


CREATE TABLE Institutions (
    Institutions_Id   SERIAL PRIMARY KEY,
    Institutions_Name VARCHAR(100) NOT NULL,
    Institutions_Type Institutions_Type NOT NULL,
    BIC_Code          VARCHAR(11),
    Moodys            VARCHAR(4) REFERENCES Credit_Ratings_LT(Moodys),
    S_P               VARCHAR(4) REFERENCES Credit_Ratings_LT(S_P),
    Fitch             VARCHAR(4) REFERENCES Credit_Ratings_LT(Fitch),
    Contact           VARCHAR(100),
    Phone             VARCHAR(20),
    Email             VARCHAR(100),
    Website           VARCHAR(255),
    Notes             TEXT,
    Ratings_Checked   DATE,           -- when the ratings were last checked, and where
    Ratings_Source    VARCHAR(500),
    embedding         vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_institutions_id   ON Institutions(Institutions_Id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_institutions_name ON Institutions(Institutions_Name);


-- Issuers: name + Moody's/S&P/Fitch ratings, mirroring Institutions' rating
-- columns (same Credit_Ratings_LT FK) — kept separate since an issuer isn't
-- a financial institution the user holds accounts with. Covers bond issuers
-- and fund/ETF issuers alike, not bonds only.
CREATE TABLE IF NOT EXISTS Issuers (
    Issuers_Id   SERIAL PRIMARY KEY,
    Issuers_Name VARCHAR(150) UNIQUE NOT NULL,
    Moodys       VARCHAR(4) REFERENCES Credit_Ratings_LT(Moodys),
    S_P          VARCHAR(4) REFERENCES Credit_Ratings_LT(S_P),
    Fitch        VARCHAR(4) REFERENCES Credit_Ratings_LT(Fitch),
    Notes        TEXT,
    Country      VARCHAR(2),      -- ISO alpha-2: where the issuer is based (exposure by country)
    Is_Government BOOLEAN,        -- TRUE = a state / government issuer; NULL = decide from the name
    Ratings_Checked DATE,         -- when the ratings were last checked, and where
    Ratings_Source  VARCHAR(500)
);

-- What the ratings of an institution or issuer were before (database/ratings.py). Empty until one
-- changes; Valid_From NULL = from the start. The newest row equals the current ratings.
CREATE TABLE IF NOT EXISTS Credit_Rating_History (
    Rating_History_Id SERIAL PRIMARY KEY,
    Institutions_Id   INTEGER REFERENCES Institutions(Institutions_Id) ON DELETE CASCADE,
    Issuers_Id        INTEGER REFERENCES Issuers(Issuers_Id) ON DELETE CASCADE,
    Moodys            VARCHAR(4),
    S_P               VARCHAR(4),
    Fitch             VARCHAR(4),
    Valid_From        DATE,
    Recorded_At       TIMESTAMPTZ DEFAULT NOW(),
    Source            TEXT,         -- the article, when the rating came from a headline
    CHECK (num_nonnulls(Institutions_Id, Issuers_Id) = 1)
);


CREATE TABLE Categories (
    Categories_Id           SERIAL PRIMARY KEY,
    Categories_Name         VARCHAR(100) NOT NULL,
    Categories_Id_Parent    INTEGER REFERENCES Categories(Categories_Id) ON DELETE CASCADE,
    Categories_Type         Categories_Type NOT NULL,
    embedding               vector(768),
    Exclude_From_Forecast   BOOLEAN DEFAULT FALSE,  -- opt-out: skip in Cash Flow Forecast's projected recurring payments
    Seasonal                BOOLEAN DEFAULT FALSE,  -- Cash Flow Forecast's Seasonal spending: this category and those below it
    UNIQUE(Categories_Name, Categories_Id_Parent)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_id   ON Categories(Categories_Id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_name ON Categories(Categories_Name, Categories_Id_Parent);


-- =============================================================================
-- SECURITIES
-- =============================================================================

CREATE TABLE Securities (
    Securities_Id        SERIAL PRIMARY KEY,
    Ticker               VARCHAR(255) UNIQUE NOT NULL,
    Securities_Name      VARCHAR(255) UNIQUE NOT NULL,
    Securities_Type      Securities_Type NOT NULL,
    Currencies_Id        INTEGER NOT NULL REFERENCES Currencies(Currencies_Id),
    Country              VARCHAR(2),          -- ISO alpha-2 (exposure by country); NULL = take it from the ISIN prefix
    Sector               VARCHAR(50),
    Industry             VARCHAR(50),
    Analyst_Rating       VARCHAR(20),
    Analyst_Target_Price NUMERIC(20, 8),
    Is_Active            BOOLEAN DEFAULT TRUE,
    Yahoo_Ticker         VARCHAR(30),
    TV_Symbol            VARCHAR(30),
    TV_Exchange          VARCHAR(30),
    ISIN                 VARCHAR(12),
    Maturity_Date        DATE,
    Coupon_Rate          NUMERIC(6, 4),
    Face_Value           NUMERIC(20, 8),
    Coupon_Frequency     VARCHAR(20) DEFAULT 'Annual',
    Is_Tax_Exempt        BOOLEAN DEFAULT FALSE,
    Tax_Category         VARCHAR(50) REFERENCES Tax_Category_Rules(Tax_Category) ON DELETE SET NULL,
    Dividend_Yield       NUMERIC(8,4),
    Dividend_Rate        NUMERIC(16,6),
    Dividend_Frequency   VARCHAR(20),
    Ex_Dividend_Date     DATE,
    Dividend_Pay_Date    DATE,
    Payout_Ratio         NUMERIC(8,4),
    Five_Year_Avg_Yield  NUMERIC(8,4),
    Dividend_Paid_As     VARCHAR(10) CHECK (Dividend_Paid_As IN ('Cash', 'Units')),   -- NULL = Cash; 'Units' = paid in new units/shares
    Issuer_Id            INTEGER REFERENCES Issuers(Issuers_Id) ON DELETE SET NULL,
    -- Some exchanges quote in a minor currency unit Yahoo reports as its own
    -- currency code — e.g. LSE ordinary shares in GBp/GBX (pence) rather than
    -- GBP (pounds), a factor of 100 apart. Downloaders divide every price/quote
    -- field for this security by Price_Scale before storing it.
    Price_Scale          NUMERIC(10,4) DEFAULT 1,
    embedding            vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_securities_id           ON Securities(Securities_Id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_securities_name         ON Securities(Securities_Name);
CREATE        INDEX IF NOT EXISTS idx_securities_yahoo_ticker ON Securities(Yahoo_Ticker)  WHERE Yahoo_Ticker IS NOT NULL;
CREATE        INDEX IF NOT EXISTS idx_securities_tv_symbol    ON Securities(TV_Symbol)     WHERE TV_Symbol IS NOT NULL;

-- Historical dividend records
CREATE TABLE IF NOT EXISTS Securities_Dividends (
    Dividend_Id    SERIAL PRIMARY KEY,
    Securities_Id  INTEGER NOT NULL
                   REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Ex_Date        DATE    NOT NULL,
    Pay_Date       DATE,
    Amount         NUMERIC(18,8) NOT NULL,
    Paid_As        VARCHAR(10) CHECK (Paid_As IN ('Cash', 'Units')),   -- this dividend only (a scrip option); NULL = the security's setting
    UNIQUE (Securities_Id, Ex_Date)
);
CREATE INDEX IF NOT EXISTS idx_sec_div_sec_id  ON Securities_Dividends(Securities_Id);
CREATE INDEX IF NOT EXISTS idx_sec_div_ex_date ON Securities_Dividends(Ex_Date);

-- =============================================================================
-- ACCOUNTS & HOLDINGS
-- =============================================================================

CREATE TABLE Accounts (
    Accounts_Id       SERIAL PRIMARY KEY,
    Accounts_Name     VARCHAR(100) UNIQUE NOT NULL,
    Accounts_Type     Accounts_Type NOT NULL,
    Institutions_Id   INTEGER REFERENCES Institutions(Institutions_Id),
    IBAN              VARCHAR(34),
    Currencies_Id     INTEGER NOT NULL REFERENCES Currencies(Currencies_Id),
    Credit_Limit      NUMERIC(18, 2) DEFAULT 0,
    Is_Active         BOOLEAN DEFAULT TRUE,
    Accounts_Id_Linked INTEGER REFERENCES Accounts(Accounts_Id),  -- investment accounts: default linked cash account
    Accounts_Balance  NUMERIC(28, 18) DEFAULT 0,                  -- high precision for crypto/satoshi
    Notes             TEXT,                                       -- free-form: account type, holders, etc.
    -- Loan-specific details (Accounts_Type='Loan' only) — see the migration note in
    -- database/connection.py's _run_startup_migrations for the rate-type rationale.
    Loan_Type                      VARCHAR(30),
    Loan_Rate_Type                 VARCHAR(10) DEFAULT 'Fixed',
    Loan_Interest_Rate_Pct         NUMERIC(7,4),
    Loan_Rate_Index                VARCHAR(50),
    Loan_Rate_Spread_Pct           NUMERIC(7,4),
    Loan_Linked_Asset_Accounts_Id  INTEGER REFERENCES Accounts(Accounts_Id) ON DELETE SET NULL,
    Loan_Opening_Date              DATE,
    Loan_Original_Balance          NUMERIC(18,2),
    Loan_Original_Length_Value     INTEGER,
    Loan_Original_Length_Unit      VARCHAR(10) DEFAULT 'Years',
    Loan_Compounding_Period        VARCHAR(20) DEFAULT 'Monthly',
    Loan_Payment_Frequency         VARCHAR(20) DEFAULT 'Monthly',
    Loan_Next_Due_Date             DATE,
    Exclude_Balance_Alerts         BOOLEAN NOT NULL DEFAULT FALSE,  -- TRUE = no negative-balance / projected-shortfall alerts for this account
    Statement_Day                  SMALLINT CHECK (Statement_Day BETWEEN 1 AND 31),  -- Credit Card: day of the month the balance to be paid is issued
    embedding         vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_id   ON Accounts(Accounts_Id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_name ON Accounts(Accounts_Name);

-- Per-account, balance-tiered interest rate schedule as published by the bank (e.g.
-- "above EUR50,000: 0.30%, up to EUR50,000: 0.15%"), dated by Effective_From so a future
-- rate change can be entered ahead of time while prior schedules are kept as history.
-- Feeds Reports -> Cash Flow Forecast's interest projection in place of the
-- derived-from-history APY% for any account that has one. Static Data -> Accounts -> %.
CREATE TABLE IF NOT EXISTS Account_Interest_Rate_Schedules (
    Account_Interest_Rate_Schedules_Id SERIAL PRIMARY KEY,
    Accounts_Id            INTEGER NOT NULL
                            REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Effective_From         DATE NOT NULL,
    Compounding_Frequency  VARCHAR(20) NOT NULL DEFAULT 'Monthly',
    -- 'Whole Balance': the entire balance earns whichever single tier it falls into.
    -- 'Marginal': tax-bracket style — each portion of the balance earns its own
    -- tier's rate. Banks use both depending on the product (e.g. Alpha Bank marks
    -- each deposit product with a footnote indicating which applies).
    Tiering_Method         VARCHAR(20) NOT NULL DEFAULT 'Whole Balance',
    Notes                  VARCHAR(255),
    UNIQUE (Accounts_Id, Effective_From)
);
CREATE INDEX IF NOT EXISTS idx_air_schedules_account
    ON Account_Interest_Rate_Schedules(Accounts_Id, Effective_From DESC);

CREATE TABLE IF NOT EXISTS Account_Interest_Rate_Tiers (
    Account_Interest_Rate_Tiers_Id     SERIAL PRIMARY KEY,
    Account_Interest_Rate_Schedules_Id INTEGER NOT NULL
        REFERENCES Account_Interest_Rate_Schedules(Account_Interest_Rate_Schedules_Id)
        ON DELETE CASCADE,
    Tier_Min_Balance            NUMERIC(18,2) NOT NULL DEFAULT 0,
    Tier_Max_Balance            NUMERIC(18,2),                     -- NULL = open-ended
    Nominal_Rate_Pct            NUMERIC(7,4) NOT NULL,
    Effective_Annual_Yield_Pct  NUMERIC(7,4) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_air_tiers_schedule
    ON Account_Interest_Rate_Tiers(Account_Interest_Rate_Schedules_Id);


CREATE TABLE Holdings (
    Holdings_Id      SERIAL PRIMARY KEY,
    Accounts_Id      INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Securities_Id    INTEGER NOT NULL REFERENCES Securities(Securities_Id),
    Quantity         NUMERIC(28, 18) NOT NULL DEFAULT 0,
    Simple_Avg_Price  NUMERIC(20, 8),
    Fifo_Avg_Price    NUMERIC(20, 8),
    Fifo_Avg_Cost_EUR NUMERIC(20, 8),  -- weighted-avg EUR cost per share at historical FX (for unrealized P&L)
    Last_Update      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    Staking          BOOLEAN DEFAULT FALSE,  -- if TRUE, these holdings are currently staked/locked up and not available for trading
    embedding        vector(768),
    UNIQUE(Accounts_Id, Securities_Id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_holdings_id     ON Holdings(Holdings_Id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_holdings_accsec ON Holdings(Accounts_Id, Securities_Id);


-- =============================================================================
-- PAYEES
-- =============================================================================

CREATE TABLE Payees (
    Payees_Id           SERIAL PRIMARY KEY,
    Payees_Name         VARCHAR(255) UNIQUE NOT NULL,
    Categories_Id_Default INTEGER REFERENCES Categories(Categories_Id),
    Notes               TEXT,
    Track_For_News      BOOLEAN DEFAULT FALSE,  -- opt-in: fetch news for this payee (e.g. an employer)
    embedding           vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payees_id   ON Payees(Payees_Id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payees_name ON Payees(Payees_Name);


-- =============================================================================
-- BANK IMPORT — RECONCILIATION SESSIONS
-- (created before Transactions so the FK can reference it)
-- =============================================================================

CREATE TABLE IF NOT EXISTS Reconciliation_Sessions (
    Session_Id          SERIAL PRIMARY KEY,
    Accounts_Id         INTEGER REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Session_Date        TIMESTAMP DEFAULT NOW(),
    Statement_Date      DATE,
    Statement_Balance   NUMERIC(18, 2),
    App_Balance         NUMERIC(18, 2),
    Difference          NUMERIC(18, 2),
    Transactions_Count  INTEGER,
    Status              VARCHAR(20) DEFAULT 'completed',
    Notes               TEXT
);


-- =============================================================================
-- TRANSACTIONS & SPLITS
-- =============================================================================

-- Recurring payment templates (defined before Transactions so the FK can reference it)
CREATE TABLE IF NOT EXISTS Recurring_Templates (
    Templates_Id        SERIAL PRIMARY KEY,
    Name                VARCHAR(100) NOT NULL,
    Accounts_Id         INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Payees_Id           INTEGER REFERENCES Payees(Payees_Id),
    Description         TEXT,
    Total_Amount        NUMERIC(28, 18),
    Periodicity         VARCHAR(20) NOT NULL DEFAULT 'Monthly',
    -- Allowed values: Daily | Weekly | Biweekly | Monthly | Quarterly | Semiannually | Annually
    Next_Due_Date       DATE NOT NULL,
    End_Date            DATE,                   -- NULL = runs indefinitely
    Auto_Confirm        BOOLEAN DEFAULT FALSE,  -- TRUE = bypass review queue. Mutually exclusive
                                                 -- with Total_Occurrences below (installments are
                                                 -- generated by confirming the prior one -- see
                                                 -- database/queries.py::_confirm_draft_row -- so
                                                 -- an installment template that also auto-confirms
                                                 -- would never trigger the rest of the series).
    Active              BOOLEAN DEFAULT TRUE,
    Accounts_Id_Target  INTEGER REFERENCES Accounts(Accounts_Id),
    Created_At          TIMESTAMPTZ DEFAULT NOW(),
    Total_Occurrences   INTEGER,                -- NULL = every generated draft stands alone (default).
                                                 -- NOT NULL = each cycle's draft, once confirmed,
                                                 -- expands into a fixed-count installment series of
                                                 -- N-1 more drafts spaced by Installment_Frequency.
                                                 -- The template itself is untouched by this -- it
                                                 -- keeps recurring on Periodicity/Next_Due_Date/
                                                 -- End_Date exactly like a normal template, spawning
                                                 -- a fresh series every time it comes due again. See
                                                 -- database/queries.py::_confirm_draft_row.
    Is_Card_Payment     BOOLEAN NOT NULL DEFAULT FALSE,  -- TRUE = a credit-card payment: Total_Amount is recalculated daily from the
                                                 -- card's balance at its latest statement date (database/card_statements.py)
    Is_Interest         BOOLEAN NOT NULL DEFAULT FALSE,  -- TRUE = the interest a bank pays on Accounts_Id: Total_Amount (net) and the splits (gross,
                                                 -- tax) are recalculated daily from its rates and balances (database/interest_payments.py)
    Interest_Tax_Pct    NUMERIC(6,3),           -- tax the bank withholds from it
    Interest_Day_Count  SMALLINT,               -- days of the year the bank counts with: 360 or 365
    Installment_Frequency VARCHAR(20),          -- Spacing between the N installments within one
                                                 -- series (independent of Periodicity, which only
                                                 -- governs when the template fires its next draft).
                                                 -- Required (app-level) whenever Total_Occurrences
                                                 -- is set; same vocabulary as Periodicity minus
                                                 -- 'Once'.
    Labels_Ids          INTEGER[],              -- go on every entry made from the template
    CONSTRAINT recurring_templates_total_occurrences_check
        CHECK (Total_Occurrences IS NULL OR Total_Occurrences >= 2)
);

CREATE TABLE IF NOT EXISTS Recurring_Template_Splits (
    Splits_Id       SERIAL PRIMARY KEY,
    Templates_Id    INTEGER NOT NULL REFERENCES Recurring_Templates(Templates_Id) ON DELETE CASCADE,
    Categories_Id   INTEGER REFERENCES Categories(Categories_Id),
    Amount          NUMERIC(28, 18),
    Memo            TEXT,
    Labels_Ids      INTEGER[]
);

CREATE INDEX IF NOT EXISTS idx_recurring_templates_due
    ON Recurring_Templates(Next_Due_Date) WHERE Active = TRUE;


CREATE TABLE Transactions (
    Transactions_Id         SERIAL PRIMARY KEY,
    Accounts_Id             INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Date                    DATE NOT NULL,            -- future dates supported (scheduled installments)
    Payees_Id               INTEGER REFERENCES Payees(Payees_Id),
    Description             TEXT,
    Total_Amount            NUMERIC(28, 18),
    Cleared                 BOOLEAN DEFAULT FALSE,    -- bank-confirmed; FALSE for future/pending
    Accounts_Id_Target      INTEGER REFERENCES Accounts(Accounts_Id),
    Total_Amount_Target     NUMERIC(28, 18),          -- target-side amount (used for cross-currency transfers)
    Transfers_Id            INTEGER,                  -- shared value links the two legs of a transfer
    Reconciled              BOOLEAN DEFAULT FALSE,    -- set TRUE when matched during bank import reconciliation
    Reconciliation_Session_Id INTEGER REFERENCES Reconciliation_Sessions(Session_Id) ON DELETE SET NULL,
    Is_Draft                BOOLEAN DEFAULT FALSE,
    Templates_Id            INTEGER REFERENCES Recurring_Templates(Templates_Id) ON DELETE SET NULL,
    Installment_Group_Id    INTEGER,                 -- shared value links every row of one
                                                       -- installment series -- mirrors Transfers_Id
                                                       -- above (no FK: set to the confirmed starter
                                                       -- row's own Transactions_Id). NULL until a
                                                       -- Total_Occurrences template's draft is
                                                       -- actually confirmed.
    Installment_Seq         INTEGER,                  -- 1 on the starter, 2..N on the generated
                                                       -- rows within one Installment_Group_Id.
    Draft_Installments      INTEGER,                  -- a pending draft's own choice: NULL = as its template,
                                                       -- 1 = single, 2+ = that many installments on confirm
    Draft_Installment_Frequency VARCHAR(20),          -- spacing when Draft_Installments is 2 or more
    Labels_Ids              INTEGER[],                -- labels of the whole transaction (Labels); NULL = none
    embedding               vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_id       ON Transactions(Transactions_Id);
CREATE        INDEX IF NOT EXISTS idx_transfers_id          ON Transactions(Transfers_Id) WHERE Transfers_Id IS NOT NULL;
CREATE        INDEX IF NOT EXISTS idx_transactions_transfers_id ON Transactions(Transfers_Id) WHERE Transfers_Id IS NOT NULL;
CREATE        INDEX IF NOT EXISTS idx_transactions_accounts_date ON Transactions(Accounts_Id, Date DESC);
CREATE        INDEX IF NOT EXISTS idx_transactions_date     ON Transactions(Date);
CREATE        INDEX IF NOT EXISTS idx_transactions_installment_group
    ON Transactions(Installment_Group_Id) WHERE Installment_Group_Id IS NOT NULL;
CREATE        INDEX IF NOT EXISTS idx_transactions_draft    ON Transactions(Is_Draft) WHERE Is_Draft = TRUE;


CREATE TABLE Splits (
    Splits_Id       SERIAL PRIMARY KEY,
    Transactions_Id INTEGER NOT NULL REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Categories_Id   INTEGER REFERENCES Categories(Categories_Id),
    Amount          NUMERIC(28, 18),
    Memo            TEXT,
    Labels_Ids      INTEGER[],                        -- labels of this part only
    embedding       vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_splits_id       ON Splits(Splits_Id);
CREATE        INDEX IF NOT EXISTS idx_splits_tx_id    ON Splits(Transactions_Id);
CREATE        INDEX IF NOT EXISTS idx_splits_category ON Splits(Categories_Id) WHERE Categories_Id IS NOT NULL;


-- =============================================================================
-- TRANSACTION BALANCE TRIGGER
-- =============================================================================

-- Draft transactions (Is_Draft = TRUE) never affect account balances until
-- they are confirmed (Is_Draft flipped to FALSE).
-- The Accounts_Id_Target branches below fire only when Total_Amount_Target is
-- explicitly set, not merely whenever Accounts_Id_Target is set. This
-- distinguishes two coexisting transfer representations:
--   - Single-row model (e.g. an investment's linked cash leg, api/routers/
--     investments.py _upsert_cash_transaction): one row carries both sides,
--     with Total_Amount_Target holding the amount to apply to the target
--     account. This branch is the only thing that updates that account's
--     balance in real time, so it must keep firing for these rows.
--   - Two-row model (e.g. Cash Register / recurring-template transfers,
--     api/routers/register.py create_transfer, create_transaction): two
--     separate rows, each already correctly updating its own account via its
--     own Total_Amount; Accounts_Id_Target is set on each purely for display/
--     lookup (which account the transfer went to/from), with Total_Amount_
--     Target left NULL. Before this fix, the old COALESCE(Total_Amount_
--     Target, -Total_Amount) fallback meant this branch fired for these too,
--     double-applying the transfer amount to both accounts on every insert/
--     update/delete (see api/routers/register.py create_transfer and
--     database/queries.py _confirm_draft_row for the application-level
--     workarounds this necessitated). Gating on Total_Amount_Target IS NOT
--     NULL makes two-row transfers rely solely on each row's own Total_Amount,
--     eliminating the double-count, while leaving the single-row model
--     unchanged.
-- Note: some older/bulk-imported transfers (e.g. via the QIF importer) set
-- Total_Amount_Target on genuine two-row pairs too, and would still
-- double-count on any future INSERT/UPDATE/DELETE of those specific rows —
-- this fix does not cover that importer-specific pattern.
-- Pension/Brokerage/Other Investment/Margin accounts maintain their balance
-- from the Investments table (see database/crud.py: update_pension_balances /
-- update_investment_balances), not from Transactions. Every UPDATE Accounts
-- below excludes those account types so a Transactions-table write can never
-- silently overwrite/corrupt their Investments-derived balance — matches the
-- exclusion already used by database/crud.py's update_accounts_balances().
CREATE OR REPLACE FUNCTION public.update_accounts_balance_with_transfer()
    RETURNS trigger
    LANGUAGE plpgsql
AS $$
BEGIN
    IF (TG_OP = 'INSERT') THEN
        IF NEW.Is_Draft THEN RETURN NULL; END IF;
        UPDATE Accounts
           SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount
         WHERE Accounts_Id = NEW.Accounts_Id
           AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
        IF NEW.Accounts_Id_Target IS NOT NULL AND NEW.Total_Amount_Target IS NOT NULL THEN
            UPDATE Accounts
               SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount_Target
             WHERE Accounts_Id = NEW.Accounts_Id_Target
               AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
        END IF;

    ELSIF (TG_OP = 'DELETE') THEN
        IF OLD.Is_Draft THEN RETURN NULL; END IF;
        UPDATE Accounts
           SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount
         WHERE Accounts_Id = OLD.Accounts_Id
           AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
        IF OLD.Accounts_Id_Target IS NOT NULL AND OLD.Total_Amount_Target IS NOT NULL THEN
            UPDATE Accounts
               SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount_Target
             WHERE Accounts_Id = OLD.Accounts_Id_Target
               AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
        END IF;

    ELSIF (TG_OP = 'UPDATE') THEN
        IF OLD.Is_Draft AND NEW.Is_Draft THEN
            RETURN NULL;
        ELSIF OLD.Is_Draft AND NOT NEW.Is_Draft THEN
            -- Draft → Confirmed: add balance
            UPDATE Accounts
               SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount
             WHERE Accounts_Id = NEW.Accounts_Id
               AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
            IF NEW.Accounts_Id_Target IS NOT NULL AND NEW.Total_Amount_Target IS NOT NULL THEN
                UPDATE Accounts
                   SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount_Target
                 WHERE Accounts_Id = NEW.Accounts_Id_Target
                   AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
            END IF;
        ELSIF NOT OLD.Is_Draft AND NEW.Is_Draft THEN
            -- Confirmed → Draft: remove balance
            UPDATE Accounts
               SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount
             WHERE Accounts_Id = OLD.Accounts_Id
               AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
            IF OLD.Accounts_Id_Target IS NOT NULL AND OLD.Total_Amount_Target IS NOT NULL THEN
                UPDATE Accounts
                   SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount_Target
                 WHERE Accounts_Id = OLD.Accounts_Id_Target
                   AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
            END IF;
        ELSE
            -- Both confirmed: normal update
            UPDATE Accounts
               SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount
             WHERE Accounts_Id = OLD.Accounts_Id
               AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
            UPDATE Accounts
               SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount
             WHERE Accounts_Id = NEW.Accounts_Id
               AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_update_balance
AFTER INSERT OR UPDATE OR DELETE ON Transactions
FOR EACH ROW EXECUTE FUNCTION update_accounts_balance_with_transfer();


-- =============================================================================
-- CORPORATE ACTIONS
-- =============================================================================

CREATE TYPE corporate_action_type AS ENUM (
    'Split',
    'Reverse Split',
    'Merger',
    'Acquisition',
    'Spinoff',
    'Rights Issue',
    'Name Change',
    'Delisting',
    'Other',
    'Default',
    'Dividend',
    'Return of Capital'
);

CREATE TABLE IF NOT EXISTS Corporate_Actions (
    Corporate_Actions_Id  SERIAL PRIMARY KEY,
    Securities_Id         INTEGER      NOT NULL REFERENCES Securities(Securities_Id),
    Action_Type           corporate_action_type NOT NULL,
    Effective_Date        DATE         NOT NULL,      -- the payment date for a dividend / return of capital
    Ex_Date               DATE,                       -- dividend / return of capital: holdings before this date are eligible
    Ratio_New             NUMERIC,
    Ratio_Old             NUMERIC,
    Gross_Per_Share       NUMERIC(18, 8),
    Tax_Rate              NUMERIC(7, 4),       -- 0–100 percent
    Paid_As               VARCHAR(10) CHECK (Paid_As IN ('Cash', 'Units')),   -- a dividend: NULL/Cash = cash; Units = Reinvest transactions
    Reinvest_Price        NUMERIC(18, 8),      -- a dividend paid in units: the price of the new units (security currency)
    Description           TEXT,
    Created_At            TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_corporate_actions_sec_date
    ON Corporate_Actions (Securities_Id, Effective_Date);

-- One row per newly-discovered corporate action (currently populated only by the
-- scheduled Yahoo split download) that the dashboard should surface until acknowledged.
CREATE TABLE IF NOT EXISTS Corporate_Action_Notifications (
    Corporate_Actions_Id INTEGER PRIMARY KEY
                          REFERENCES Corporate_Actions(Corporate_Actions_Id) ON DELETE CASCADE,
    Acknowledged         BOOLEAN DEFAULT FALSE,
    Created_At           TIMESTAMP DEFAULT NOW()
);


-- =============================================================================
-- INVESTMENTS
-- =============================================================================

CREATE TABLE Investments (
    Investments_Id   SERIAL PRIMARY KEY,
    Accounts_Id      INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Securities_Id    INTEGER REFERENCES Securities(Securities_Id),
    Date             DATE NOT NULL,
    Action           Investments_Action NOT NULL,
    Quantity         NUMERIC(28, 18),
    Price_Per_Share  NUMERIC(20, 8),
    Commission          NUMERIC(20, 8) DEFAULT 0,
    Total_Amount_AccCur NUMERIC(28, 18),             -- total in the investment account currency
    Total_Amount_SecCur NUMERIC(28, 18),             -- total in the security's native currency
    FX_Rate             NUMERIC(20, 8) DEFAULT 1.0,  -- rate used at booking: sec_cur → acc_cur
    Description      TEXT,
    Transactions_Id  INTEGER REFERENCES Transactions(Transactions_Id),  -- linked cash-side row (BuyX/SellX/DivX)
    Instrument_Type  instrument_type,  -- optional: actual traded instrument (e.g. CFDOnETF, CFDOnStock)
                                                  -- overrides Security.Is_Tax_Exempt for tax calculations when set
    Tax_Amount          NUMERIC(18, 6),              -- withholding tax (negative = tax withheld, in account currency)
    Booked_Cash_AccCur  NUMERIC(28, 18),             -- the cash the broker actually booked for the trade (signed); NULL = derive from Total_Amount_AccCur
    Corporate_Actions_Id INTEGER REFERENCES Corporate_Actions(Corporate_Actions_Id) ON DELETE SET NULL,
    Transfers_Id     INTEGER,                        -- shared value links the legs of an inter-account transfer/conversion
    embedding        vector(768)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_investments_id          ON Investments(Investments_Id);
CREATE        INDEX IF NOT EXISTS idx_investments_linked_tx   ON Investments(Transactions_Id) WHERE Transactions_Id IS NOT NULL;
CREATE        INDEX IF NOT EXISTS idx_investments_accsec_date ON Investments(Accounts_Id, Securities_Id, Date DESC);
CREATE        INDEX IF NOT EXISTS idx_investments_action      ON Investments(Action);
CREATE        INDEX IF NOT EXISTS idx_investments_transfers_id ON Investments(Transfers_Id) WHERE Transfers_Id IS NOT NULL;
CREATE        INDEX IF NOT EXISTS idx_investments_date        ON Investments(Date);
-- Covering index for P&L reconstruction — eliminates heap fetches for common columns
CREATE        INDEX IF NOT EXISTS idx_investments_accsec_covering
    ON Investments(Accounts_Id, Securities_Id, Date DESC)
    INCLUDE (Action, Quantity, Total_Amount_AccCur, Total_Amount_SecCur, FX_Rate, Price_Per_Share);
CREATE        INDEX IF NOT EXISTS idx_investments_corporate_actions_id
    ON Investments(Corporate_Actions_Id) WHERE Corporate_Actions_Id IS NOT NULL;


-- =============================================================================
-- HOLDINGS TRIGGER (Quantity safety net — cost basis is Python's job)
-- =============================================================================

-- This trigger only guarantees Holdings.Quantity stays correct immediately after
-- any INSERT/UPDATE on Investments — a plain signed net sum, which needs no lot
-- matching and is always right regardless of long/short history. It deliberately
-- does NOT attempt Simple_Avg_Price / Fifo_Avg_Price / Fifo_Avg_Cost_EUR: those
-- require proper signed-lot FIFO matching (to handle short positions and
-- negative-quantity adjustment rows correctly), which is done authoritatively by
-- database.crud.update_holdings() (Python), called by every code path that
-- writes to Investments. The previous version of this trigger tried to
-- approximate FIFO here by comparing aggregate total-buys-vs-total-sells sign
-- for the whole account/security history, which broke silently whenever a
-- position went both long and short over its lifetime, or had negative-quantity
-- Reinvest rows (e.g. daily interest-accrual reversals on cash-fund holdings) —
-- in one observed case making a real ~2.8-unit holding vanish (Quantity came out
-- as exactly 0 and the Holdings row got deleted).
CREATE OR REPLACE FUNCTION public.update_holdings_from_investments()
    RETURNS trigger
    LANGUAGE plpgsql
AS $$
BEGIN
    -- Account-level entries (fees, VAT, interest, …) have no underlying
    -- instrument and are intentionally stored with Securities_Id = NULL —
    -- Holdings.Securities_Id is NOT NULL, so skip them rather than error.
    IF NEW.Securities_Id IS NULL THEN
        RETURN NEW;
    END IF;

    INSERT INTO Holdings (Accounts_Id, Securities_Id, Quantity, Last_Update)
    SELECT
        NEW.Accounts_Id,
        NEW.Securities_Id,
        COALESCE(SUM(
            CASE WHEN Action IN ('Buy', 'Reinvest', 'ShrIn') THEN Quantity
                 WHEN Action IN ('Sell', 'ShrOut')           THEN -Quantity
                 ELSE 0 END
        ), 0),
        CURRENT_TIMESTAMP
    FROM Investments
    WHERE Accounts_Id  = NEW.Accounts_Id
      AND Securities_Id = NEW.Securities_Id
      AND Action IN ('Buy', 'Reinvest', 'ShrIn', 'Sell', 'ShrOut')
    ON CONFLICT (Accounts_Id, Securities_Id)
    DO UPDATE SET
        Quantity    = EXCLUDED.Quantity,
        Last_Update = EXCLUDED.Last_Update;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_update_holdings
AFTER INSERT OR UPDATE ON Investments
FOR EACH ROW EXECUTE FUNCTION update_holdings_from_investments();

-- Margin positions (database/margin.py): each margin investment account carries the open notional of its
-- positions in an offset liability account, and every trade's cash leg is linked to the trade it belongs to.
CREATE TABLE IF NOT EXISTS Margin_Offset_Accounts (
    Accounts_Id        INTEGER PRIMARY KEY REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Offset_Accounts_Id INTEGER NOT NULL REFERENCES Accounts(Accounts_Id)
);

CREATE TABLE IF NOT EXISTS Margin_Legs (
    Transactions_Id INTEGER PRIMARY KEY REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Investments_Id  INTEGER UNIQUE REFERENCES Investments(Investments_Id) ON DELETE SET NULL
);


-- =============================================================================
-- HISTORICAL MARKET DATA
-- =============================================================================

CREATE TABLE Historical_Prices (
    Securities_Id   INTEGER REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Date            DATE NOT NULL,
    Close           NUMERIC(20, 8) NOT NULL,
    High            NUMERIC(20, 8),
    Low             NUMERIC(20, 8),
    Volume          BIGINT,
    Source          VARCHAR(50),
    Downloaded_At   TIMESTAMPTZ,
    embedding       vector(768),
    PRIMARY KEY (Securities_Id, Date)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_price_id       ON Historical_Prices(Securities_Id, Date);
CREATE        INDEX IF NOT EXISTS idx_prices_sec_date ON Historical_Prices(Securities_Id, Date DESC);
CREATE INDEX IF NOT EXISTS idx_price_source ON Historical_Prices(Source);

-- Migration (run once on existing databases):
-- ALTER TABLE Historical_Prices
--     ADD COLUMN IF NOT EXISTS Source        VARCHAR(50),
--     ADD COLUMN IF NOT EXISTS Downloaded_At TIMESTAMPTZ;
-- CREATE INDEX IF NOT EXISTS idx_price_source ON Historical_Prices(Source);


CREATE TABLE Historical_FX (
    Currencies_Id_1 INTEGER REFERENCES Currencies(Currencies_Id),
    Currencies_Id_2 INTEGER REFERENCES Currencies(Currencies_Id),
    Date            DATE NOT NULL,
    FX_Rate         NUMERIC(18, 10) NOT NULL,
    embedding       vector(768),
    PRIMARY KEY (Currencies_Id_1, Currencies_Id_2, Date)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fxrate_id       ON Historical_FX(Currencies_Id_1, Currencies_Id_2, Date);
CREATE        INDEX IF NOT EXISTS idx_fx_currency_date ON Historical_FX(Currencies_Id_1, Date DESC);

-- Interest rates (€STR, SOFR, ECB deposit rate, Fed target range, ...), normalised like
-- Securities/Historical_Prices: Rate_Series holds each rate's definition, Historical_Rates its
-- daily values. Another rate (e.g. a JPY one) is just a new Rate_Series row — see
-- database/rates.py and data/downloaders.py::download_interest_rates(). The default series are
-- seeded by database/connection.py's startup migrations, which also run on a fresh install.
CREATE TABLE IF NOT EXISTS Rate_Series (
    Rate_Series_Id  SERIAL PRIMARY KEY,
    Code            VARCHAR(30)  UNIQUE NOT NULL,                  -- ESTR, SOFR, ECB_DFR ...
    Name            VARCHAR(100) NOT NULL,
    Currencies_Id   INTEGER REFERENCES Currencies(Currencies_Id),
    Rate_Type       VARCHAR(20)  NOT NULL DEFAULT 'Overnight'
                    CHECK (Rate_Type IN ('Overnight', 'Policy', 'Target Upper', 'Target Lower', 'Other')),
    Provider        VARCHAR(20)  NOT NULL DEFAULT 'MANUAL'
                    CHECK (Provider IN ('ECB', 'NYFED', 'FRED', 'BOE', 'SNB', 'BOC', 'BOJ', 'RBA', 'MANUAL')),
    Provider_Key    VARCHAR(200),                                  -- ECB series key / NY Fed path / FRED series id
    Provider_Field  VARCHAR(50),                                   -- NY Fed JSON field (default percentRate)
    Is_Active       BOOLEAN NOT NULL DEFAULT TRUE,
    Alerts_Enabled  BOOLEAN NOT NULL DEFAULT TRUE,
    Sort_Order      INTEGER NOT NULL DEFAULT 100,
    Notes           TEXT
);

CREATE TABLE IF NOT EXISTS Historical_Rates (
    Rate_Series_Id  INTEGER NOT NULL REFERENCES Rate_Series(Rate_Series_Id) ON DELETE CASCADE,
    Date            DATE NOT NULL,
    Rate_Pct        NUMERIC(10, 5) NOT NULL,                       -- percent, e.g. 2.44200 = 2.442%
    Source          VARCHAR(50),
    Downloaded_At   TIMESTAMPTZ,
    PRIMARY KEY (Rate_Series_Id, Date)
);
CREATE INDEX IF NOT EXISTS idx_rates_series_date ON Historical_Rates(Rate_Series_Id, Date DESC);

-- Which fund to compare against which overnight rate series (e.g. XEON vs €STR): a fund that
-- should track a rate is flagged when it lags it by more than Alert_Threshold_PP over Window_Days.
CREATE TABLE IF NOT EXISTS Rate_Tracking (
    Rate_Tracking_Id    SERIAL PRIMARY KEY,
    Securities_Id       INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Rate_Series_Id      INTEGER NOT NULL REFERENCES Rate_Series(Rate_Series_Id) ON DELETE CASCADE,
    Window_Days         INTEGER NOT NULL DEFAULT 90 CHECK (Window_Days >= 7),
    Alert_Threshold_PP  NUMERIC(5, 2) NOT NULL DEFAULT 0.25,
    Is_Active           BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE (Securities_Id, Rate_Series_Id)
);


-- =============================================================================
-- TRANSFER ISSUES  (audit log for unmatched / problematic transfers)
-- =============================================================================

CREATE TABLE IF NOT EXISTS Transfer_Issues (
    Issue_Id         SERIAL PRIMARY KEY,
    Issue_Type       VARCHAR(50) NOT NULL,
    Status           VARCHAR(20) NOT NULL DEFAULT 'Open',
    Transactions_Id_A INTEGER REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Transactions_Id_B INTEGER REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Date_A           DATE,
    Date_B           DATE,
    Amount_A         NUMERIC(28, 18),
    Amount_B         NUMERIC(28, 18),
    Accounts_Id_A    INTEGER REFERENCES Accounts(Accounts_Id),
    Accounts_Id_B    INTEGER REFERENCES Accounts(Accounts_Id),
    Description_A    TEXT,
    Description_B    TEXT,
    Notes            TEXT,
    Created_At       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    Resolved_At      TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_transfer_issues_status ON Transfer_Issues(Status);


-- =============================================================================
-- APP SETTINGS  (key-value store for user preferences)
-- =============================================================================

CREATE TABLE IF NOT EXISTS App_Settings (
    Key   TEXT PRIMARY KEY,
    Value TEXT
);


-- =============================================================================
-- USERS & SESSIONS  (login auth — see database/migrations/014_users_sessions.sql)
-- =============================================================================

CREATE TABLE IF NOT EXISTS Users (
    Users_Id      SERIAL PRIMARY KEY,
    Username      VARCHAR(100) UNIQUE NOT NULL,
    Password_Hash TEXT NOT NULL,
    Created_At    TIMESTAMPTZ DEFAULT now()
);

-- Roles: 'admin' (everything), 'limited' (read and write on the accounts mapped to the user below) or 'readonly' (read only on those accounts) — api/access.py.
ALTER TABLE Users ADD COLUMN IF NOT EXISTS Role TEXT NOT NULL DEFAULT 'admin';
-- A read-only user that reads the household's Plan, Retirement plans, Budgets and Goals instead of its own (Account → Users and access; an MCP server's login, say).
ALTER TABLE Users ADD COLUMN IF NOT EXISTS Shares_Household BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS User_Account_Access (
    Users_Id    INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
    Accounts_Id INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    PRIMARY KEY (Users_Id, Accounts_Id)
);

-- Sessions.Token_Hash stores a SHA-256 hash of the session cookie's random token,
-- never the raw token itself — a leaked DB backup shouldn't hand over live sessions.
CREATE TABLE IF NOT EXISTS Sessions (
    Sessions_Id SERIAL PRIMARY KEY,
    Token_Hash  TEXT UNIQUE NOT NULL,
    Users_Id    INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
    Created_At  TIMESTAMPTZ DEFAULT now(),
    Expires_At  TIMESTAMPTZ NOT NULL,
    Mfa         BOOLEAN NOT NULL DEFAULT FALSE       -- opened with the second step done, or by a user without two-factor
);

-- Two-factor sign-in (api/mfa.py): the authenticator secret (encrypted with a key kept outside the database), when it was turned on,
-- the recovery codes (hashed) and the last code's time step, since a code works once.
ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Secret_Enc TEXT;
ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Enabled_At TIMESTAMPTZ;
ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Recovery TEXT;
ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Last_Step BIGINT;
-- Between the password and the code: a short-lived token in its own cookie (purpose 'code' or 'setup').
CREATE TABLE IF NOT EXISTS Mfa_Pending (
    Token_Hash TEXT PRIMARY KEY,
    Users_Id   INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
    Purpose    TEXT NOT NULL,
    Expires_At TIMESTAMPTZ NOT NULL
);
-- Devices that skip the code for 30 days ("Trust this device"); the cookie's token is stored hashed.
CREATE TABLE IF NOT EXISTS Trusted_Devices (
    Trusted_Devices_Id SERIAL PRIMARY KEY,
    Users_Id     INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
    Token_Hash   TEXT UNIQUE NOT NULL,
    Label        TEXT,
    Created_At   TIMESTAMPTZ NOT NULL DEFAULT now(),
    Last_Used_At TIMESTAMPTZ,
    Expires_At   TIMESTAMPTZ NOT NULL
);

-- Failed sign-ins, for the login lockout (api/routers/auth.py): a username or an address with too many
-- recent failures is refused for a while. Rows older than a day are removed as new failures come in.
CREATE TABLE IF NOT EXISTS Login_Failures (
    Login_Failures_Id SERIAL PRIMARY KEY,
    Username          VARCHAR(100) NOT NULL,
    Ip                VARCHAR(64)  NOT NULL,
    Failed_At         TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_login_failures_at ON Login_Failures(Failed_At);


-- =============================================================================
-- GOALS
-- =============================================================================

CREATE TABLE IF NOT EXISTS Goals (
    Goal_Id        SERIAL PRIMARY KEY,
    Goal_Name      VARCHAR(200) NOT NULL,
    Target_Amount  NUMERIC(15, 2) NOT NULL,
    Target_Date    DATE,
    Current_Amount NUMERIC(15, 2) DEFAULT 0,
    Notes          TEXT,
    Is_Active      BOOLEAN DEFAULT TRUE,
    Created_At     TIMESTAMP DEFAULT NOW()
);
-- A restricted user's goals, plan steps, retirement plans and budgets are their own: Owner_Users_Id is theirs, NULL is the household's (an admin's) — api/access.py owner_now().
ALTER TABLE Goals ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE;


-- =============================================================================
-- BUDGETS
-- =============================================================================

CREATE TABLE IF NOT EXISTS Budgets (
    Budget_Id     SERIAL PRIMARY KEY,
    Year          INTEGER NOT NULL,
    Month         INTEGER NOT NULL,
    Categories_Id INTEGER NOT NULL REFERENCES Categories(Categories_Id),
    Budget_Amount NUMERIC(15, 2) NOT NULL,
    UNIQUE(Year, Month, Categories_Id)
);

CREATE TABLE IF NOT EXISTS Annual_Budgets (
    Budget_Id     SERIAL PRIMARY KEY,
    Year          INTEGER NOT NULL,
    Categories_Id INTEGER NOT NULL REFERENCES Categories(Categories_Id),
    Budget_Amount NUMERIC(15, 2) NOT NULL,
    UNIQUE(Year, Categories_Id)
);

-- Budget carry-over: a category whose leftover of a year goes into the next one; From_Year is the first year that counts.
CREATE TABLE IF NOT EXISTS Budget_Carryover (
    Budget_Carryover_Id SERIAL PRIMARY KEY,
    Categories_Id  INTEGER NOT NULL REFERENCES Categories(Categories_Id) ON DELETE CASCADE,
    Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE,
    From_Year      INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_budget_carryover ON Budget_Carryover (Categories_Id, (COALESCE(Owner_Users_Id, 0)));
ALTER TABLE Annual_Budgets ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE;
ALTER TABLE Annual_Budgets DROP CONSTRAINT IF EXISTS annual_budgets_year_categories_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_annual_budgets_owner ON Annual_Budgets (Year, Categories_Id, (COALESCE(Owner_Users_Id, 0)));


-- =============================================================================
-- BANK IMPORT — PROFILES, RULES & HISTORY
-- =============================================================================

CREATE TABLE IF NOT EXISTS Import_Profiles (
    Profile_Id            SERIAL PRIMARY KEY,
    Profile_Name          VARCHAR(100) UNIQUE NOT NULL,
    Bank_Name             VARCHAR(100),
    File_Type             VARCHAR(10)  DEFAULT 'xlsx',
    Date_Column           VARCHAR(100),
    Description_Column    VARCHAR(100),
    Debit_Column          VARCHAR(100),
    Credit_Column         VARCHAR(100),
    Amount_Column         VARCHAR(100),
    Balance_Column        VARCHAR(100),
    Date_Format           VARCHAR(30)  DEFAULT '%d/%m/%Y',
    Encoding              VARCHAR(20)  DEFAULT 'utf-8',
    Skip_Rows             INTEGER      DEFAULT 0,
    Decimal_Separator     VARCHAR(1)   DEFAULT '.',
    Thousands_Separator   VARCHAR(1)   DEFAULT ',',
    Sign_Convention       VARCHAR(20)  DEFAULT 'debit_credit',
    Invert_Amounts        BOOLEAN      DEFAULT FALSE,
    Installment_Column    VARCHAR(100) DEFAULT '',
    Secondary_Date_Column VARCHAR(100) DEFAULT '',
    Fee_Columns           VARCHAR(300) DEFAULT '',
    Created_At            TIMESTAMP    DEFAULT NOW()
);


CREATE TABLE IF NOT EXISTS Payee_Rules (
    Rule_Id       SERIAL PRIMARY KEY,
    Pattern       VARCHAR(500) NOT NULL,
    Match_Type    VARCHAR(20) DEFAULT 'contains',   -- contains | starts_with | exact | regex
    Payees_Id     INTEGER REFERENCES Payees(Payees_Id) ON DELETE SET NULL,
    Categories_Id INTEGER REFERENCES Categories(Categories_Id) ON DELETE SET NULL,
    Priority      INTEGER DEFAULT 0,
    Created_At    TIMESTAMP DEFAULT NOW()
);


-- Static Data → Clean-up (database/cleanup.py): suggestions the user said are fine as they are
CREATE TABLE IF NOT EXISTS Cleanup_Kept (
    Kind     VARCHAR(10) NOT NULL,          -- 'payees' (Key: the two ids) | 'category' (Key: the split's id and its category)
    Key      TEXT NOT NULL,
    Kept_At  TIMESTAMP DEFAULT NOW(),
    PRIMARY KEY (Kind, Key)
);

-- Payees merged into another one, kept so that the merge can be undone
CREATE TABLE IF NOT EXISTS Merged_Payees (
    Payees_Id  INTEGER PRIMARY KEY,
    Into_Id    INTEGER NOT NULL,
    Action_Id  TEXT,                        -- as in Change_Log
    Merged_At  TIMESTAMP DEFAULT NOW(),
    Payee      JSONB NOT NULL,
    Used_In    JSONB NOT NULL               -- its rules, recurring templates and learnt bank texts, by table
);

-- What Import & Reconcile learns from each Apply: the payee and category a
-- bank text was given, imported or matched, for its suggestions
-- (ai/import_suggest.py).
CREATE TABLE IF NOT EXISTS Import_Statement_History (
    History_Id      SERIAL PRIMARY KEY,
    Accounts_Id     INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Description_Key TEXT    NOT NULL,   -- the bank text without dates and short numbers
    Amount_Sign     SMALLINT NOT NULL DEFAULT 0,   -- +1 credit / -1 debit / 0 unknown
    Last_Action     VARCHAR(20) NOT NULL,          -- 'Import' | 'Reconcile' | 'Skip'
    Payees_Id       INTEGER REFERENCES Payees(Payees_Id) ON DELETE SET NULL,
    Categories_Id   INTEGER REFERENCES Categories(Categories_Id) ON DELETE SET NULL,
    Last_Seen       TIMESTAMP DEFAULT NOW(),
    Seen_Count      INTEGER DEFAULT 1,
    UNIQUE(Accounts_Id, Description_Key, Amount_Sign)
);


-- =============================================================================
-- AI SUMMARIES
-- =============================================================================

CREATE TABLE IF NOT EXISTS AI_Weekly_Summaries (
    Summary_Id   SERIAL PRIMARY KEY,
    Week_Start   DATE NOT NULL UNIQUE,
    Generated_At TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    Summary_Text TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_weekly_summaries_week ON AI_Weekly_Summaries(Week_Start);

CREATE TABLE IF NOT EXISTS AI_Monthly_Summaries (
    Summary_Id   SERIAL PRIMARY KEY,
    Month_Start  DATE NOT NULL UNIQUE,
    Generated_At TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    Summary_Text TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_monthly_summaries_month ON AI_Monthly_Summaries(Month_Start);

-- Recurring: a template's entry already in Oikos (imported, or typed before it came due), linked to the template instead of
-- a draft copy being made (database/recurring_match.py). Status: linked (shown until acknowledged), seen, rejected.
CREATE TABLE IF NOT EXISTS Recurring_Matches (
    Recurring_Matches_Id  SERIAL PRIMARY KEY,
    Templates_Id          INTEGER NOT NULL REFERENCES Recurring_Templates(Templates_Id) ON DELETE CASCADE,
    Transactions_Id       INTEGER NOT NULL REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Due_Date              DATE NOT NULL,
    How                   VARCHAR(10) NOT NULL DEFAULT 'auto',
    Status                VARCHAR(10) NOT NULL DEFAULT 'linked',
    Matched_At            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    Labels_Added          INTEGER[],              -- the labels the entry got from the template, taken off again by "Not the same"
    UNIQUE (Templates_Id, Transactions_Id)
);

-- Recurring → Missing: an instalment series (by its first transaction) or a Pending entry the user closed, as finished or ignored (database/instalments.py).
CREATE TABLE IF NOT EXISTS Instalment_Closed (
    Transactions_Id  INTEGER NOT NULL REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Kind             VARCHAR(10) NOT NULL,        -- stopped, skipped, pending
    Status           VARCHAR(10) NOT NULL,        -- finished, ignored
    Closed_At        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    Reason           VARCHAR(20),                 -- how what was left got settled: paid_elsewhere, paid_off, offset, gift, cancelled, other
    Note             VARCHAR(500),
    PRIMARY KEY (Transactions_Id, Kind)
);

-- Recurring → Owed to me: what others are to pay back, in Repayments × Amount (database/owed.py). The repayments are found among the incoming
-- transactions each time; Owed_Repayments keeps only what the user said about one: it counts, or it does not.
CREATE TABLE IF NOT EXISTS Owed_To_Me (
    Owed_Id          SERIAL PRIMARY KEY,
    Title            VARCHAR(200) NOT NULL,
    Payees_Id        INTEGER NOT NULL REFERENCES Payees(Payees_Id),
    Transactions_Id  INTEGER REFERENCES Transactions(Transactions_Id) ON DELETE SET NULL,      -- the purchase, when there is one
    Currencies_Id    INTEGER REFERENCES Currencies(Currencies_Id),
    Amount           NUMERIC(18,2) NOT NULL CHECK (Amount > 0),                                -- of one repayment
    Repayments       INTEGER NOT NULL DEFAULT 1 CHECK (Repayments BETWEEN 1 AND 360),
    Every            VARCHAR(20) NOT NULL DEFAULT 'Monthly',
    First_Due        DATE NOT NULL,
    Note             VARCHAR(500),
    Settled_On       DATE,                                                                     -- closed by the user, whatever was left
    Settled_How      VARCHAR(20),
    Settled_Note     VARCHAR(500),
    Created_At       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS Owed_Repayments (
    Owed_Id          INTEGER NOT NULL REFERENCES Owed_To_Me(Owed_Id) ON DELETE CASCADE,
    Transactions_Id  INTEGER NOT NULL REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Counts           BOOLEAN NOT NULL,
    PRIMARY KEY (Owed_Id, Transactions_Id)
);

-- Reports → Credit Cards: an interest charge you have looked into, with a note; it leaves the warning (database/card_interest.py).
CREATE TABLE IF NOT EXISTS Card_Interest_Checks (
    Transactions_Id  INTEGER PRIMARY KEY REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
    Note             VARCHAR(255),
    Checked_At       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Reports → Credit Cards: each card's rates (purchases, cash withdrawals), the levy added on top (Greece: N. 128/75, 0.60%),
-- the late-payment surcharge in points and the minimum payment where the card terms give it; one row per Effective_From.
CREATE TABLE IF NOT EXISTS Card_Interest_Rates (
    Card_Interest_Rates_Id  SERIAL PRIMARY KEY,
    Accounts_Id             INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Effective_From          DATE NOT NULL,
    Purchase_Rate_Pct       NUMERIC(7,4) NOT NULL,
    Cash_Rate_Pct           NUMERIC(7,4),
    Levy_Pct                NUMERIC(6,4) NOT NULL DEFAULT 0.60,
    Late_Surcharge_Pct      NUMERIC(6,4) NOT NULL DEFAULT 0,
    Min_Payment_Pct         NUMERIC(6,3),
    Min_Payment_Amount      NUMERIC(14,2),
    Notes                   VARCHAR(255),
    UNIQUE (Accounts_Id, Effective_From)
);

-- Reports -> Year in Review: the AI's annual summary and the figures it was written from (ai/annual_summary.py); re-run at will.
-- One per year and set of accounts: Accounts_Key '' = every account, else an Account Preset's sorted ids ('3,7,12').
CREATE TABLE IF NOT EXISTS AI_Annual_Summaries (
    Year         INTEGER NOT NULL,
    Accounts_Key TEXT NOT NULL DEFAULT '',
    Preset_Id    INTEGER,
    Preset_Name  TEXT,
    Generated_At TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    Summary_Text TEXT NOT NULL,
    Figures      JSONB,
    PRIMARY KEY (Year, Accounts_Key)
);


-- =============================================================================
-- REPORTING & ANALYTICS
-- =============================================================================

CREATE TABLE IF NOT EXISTS Allocation_Targets (
    Securities_Type VARCHAR(50) PRIMARY KEY,
    Target_Pct      NUMERIC(5, 2) NOT NULL DEFAULT 0,
    Notes           TEXT
);
-- Seed with zeros; update via Settings UI or direct SQL
INSERT INTO Allocation_Targets (Securities_Type, Target_Pct) VALUES
    ('Stock',        0),
    ('ETF',          0),
    ('Bond',         0),
    ('Mutual Fund',  0),
    ('Crypto',       0),
    ('Option',       0),
    ('Commodity',    0),
    ('PF_Unit',      0),
    ('CFD',          0),
    ('Closed-End Fund', 0)
ON CONFLICT (Securities_Type) DO NOTHING;

-- X-Ray Asset Allocation targets — keyed by X-Ray's look-through asset classes
-- (Stocks/Cash/Bonds/Commodities/Crypto/Other/Preferred/Convertible), separate
-- from Allocation_Targets above since a fund's value splits across multiple
-- classes here instead of counting entirely under one Securities_Type.
CREATE TABLE IF NOT EXISTS XRay_Allocation_Targets (
    Asset_Class VARCHAR(30) PRIMARY KEY,
    Target_Pct  NUMERIC(5, 2) NOT NULL DEFAULT 0
);


CREATE TABLE IF NOT EXISTS Benchmark_Presets (
    Preset_Id   SERIAL PRIMARY KEY,
    Preset_Name VARCHAR(100) UNIQUE NOT NULL,
    Account_Ids INTEGER[] NOT NULL DEFAULT '{}',
    Created_At  TIMESTAMP DEFAULT NOW(),
    Updated_At  TIMESTAMP DEFAULT NOW()
);

-- Saved account-selection presets, shared across several report sections
-- (Inv. Performance / Correlation, Net Worth, Investment Position) — Report_Scope
-- keeps each section's preset names in their own namespace.
CREATE TABLE IF NOT EXISTS Portfolio_Presets (
    Preset_Id    SERIAL PRIMARY KEY,
    Report_Scope VARCHAR(32) NOT NULL DEFAULT 'inv_performance',
    Preset_Name  VARCHAR(100) NOT NULL,
    Account_Ids  INTEGER[] NOT NULL DEFAULT '{}',
    Created_At   TIMESTAMP DEFAULT NOW(),
    Updated_At   TIMESTAMP DEFAULT NOW()
);
-- A preset is the household's (an admin's: no owner) or a restricted user's own, so its name is unique per report and owner.
ALTER TABLE Portfolio_Presets ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_portfolio_presets_owner ON Portfolio_Presets (Report_Scope, Preset_Name, (COALESCE(Owner_Users_Id, 0)));

CREATE TABLE IF NOT EXISTS Custom_Report_Presets (
    Preset_Id   SERIAL PRIMARY KEY,
    Preset_Name VARCHAR(100) UNIQUE NOT NULL,
    Config      JSONB NOT NULL DEFAULT '{}',
    Created_At  TIMESTAMP DEFAULT NOW(),
    Updated_At  TIMESTAMP DEFAULT NOW()
);
-- A preset is the household's (an admin's: no owner) or a restricted user's own, so its name is unique per owner.
ALTER TABLE Custom_Report_Presets ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE;
ALTER TABLE Custom_Report_Presets DROP CONSTRAINT IF EXISTS custom_report_presets_preset_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_custom_report_presets_owner ON Custom_Report_Presets (Preset_Name, (COALESCE(Owner_Users_Id, 0)));

-- U.S. Shiller CAPE (cyclically adjusted P/E) monthly time series, auto-imported
-- from Robert Shiller's own dataset (shillerdata.com / Yale) — see
-- data/downloaders.py::download_shiller_cape(). One row per calendar month back
-- to 1871.
CREATE TABLE IF NOT EXISTS Shiller_Cape (
    Cape_Date   DATE PRIMARY KEY,
    Cape_Ratio  NUMERIC(10, 4) NOT NULL,
    Updated_At  TIMESTAMP DEFAULT NOW()
);

-- Country-level CAPE ratios — unlike Shiller_Cape above, no free structured/API
-- source exists for these (e.g. Siblis Research publishes a browsable table but
-- no export), so these are entered by hand, one row per country/date snapshot
-- the user chooses to record.
CREATE TABLE IF NOT EXISTS Country_Cape_Ratios (
    Country_Cape_Id SERIAL PRIMARY KEY,
    Country         VARCHAR(100) NOT NULL,
    As_Of_Date      DATE NOT NULL,
    Cape_Ratio      NUMERIC(10, 4) NOT NULL,
    Source          VARCHAR(200),
    Updated_At      TIMESTAMP DEFAULT NOW(),
    UNIQUE (Country, As_Of_Date)
);

-- Server-side UI preferences (decimal/date format, saved report filters, last-used
-- tabs, etc.) so they follow the user across browsers/devices/origins instead of
-- being trapped in a single browser's localStorage. One set per user (Users_Id); NULL is
-- the household's — 'app-settings', and what existed before preferences were per user.
CREATE TABLE IF NOT EXISTS User_Preferences (
    Pref_Key   VARCHAR(100) NOT NULL,
    Pref_Value JSONB NOT NULL,
    Updated_At TIMESTAMP DEFAULT NOW(),
    Users_Id   INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_preferences_owner ON User_Preferences (Pref_Key, (COALESCE(Users_Id, 0)));

-- Separate, older generic text key-value store (predates User_Preferences above) —
-- still actively used for broker-integration credentials/tokens (Saxo, Coinbase,
-- Crypto.com) and importer response caching, see get_app_setting/save_app_setting
-- in database/queries.py.
CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT
);


-- =============================================================================
-- IMPORT SUPPORT TABLES
-- =============================================================================

-- Transactions deleted by Import & Reconcile, kept whole (with their splits) so the import can be undone.
CREATE TABLE IF NOT EXISTS Import_Deleted_Transactions (
    Id              SERIAL PRIMARY KEY,
    Session_Id      INTEGER,
    Transactions_Id INTEGER,
    Tx              JSONB NOT NULL,
    Splits          JSONB NOT NULL,
    Deleted_At      TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS import_ignored_records (
    source     TEXT        NOT NULL,
    desc_key   TEXT        NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (source, desc_key)
);

CREATE TABLE IF NOT EXISTS import_security_mappings (
    source          TEXT    NOT NULL,
    source_symbol   TEXT    NOT NULL,
    securities_id   INTEGER NOT NULL,
    PRIMARY KEY (source, source_symbol)
);

-- =============================================================================
-- WATCHLIST & ALERTS
-- =============================================================================

CREATE TABLE IF NOT EXISTS Watchlist (
    Watchlist_Id  SERIAL PRIMARY KEY,
    Securities_Id INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Target_Price  NUMERIC(20,8),
    Stop_Loss     NUMERIC(20,8),
    Note          TEXT,
    Added_Date    DATE DEFAULT CURRENT_DATE,
    UNIQUE(Securities_Id)
);

-- =============================================================================
-- NEWS
-- =============================================================================

CREATE TABLE IF NOT EXISTS News_Items (
    News_Id      SERIAL PRIMARY KEY,
    Source_Type  VARCHAR(20) NOT NULL CHECK (Source_Type IN ('Security', 'Institution', 'Payee')),
    Source_Id    INTEGER NOT NULL,  -- Securities_Id / Institutions_Id / Payees_Id, matching Source_Type
    Title        TEXT NOT NULL,
    Url          TEXT NOT NULL,
    Publisher    VARCHAR(150),
    Summary      TEXT,
    Published_At TIMESTAMPTZ,
    Fetched_At   TIMESTAMPTZ DEFAULT NOW(),
    Is_Read      BOOLEAN DEFAULT FALSE,
    UNIQUE(Source_Type, Source_Id, Url)
);
CREATE INDEX IF NOT EXISTS idx_news_items_source    ON News_Items(Source_Type, Source_Id);
CREATE INDEX IF NOT EXISTS idx_news_items_published ON News_Items(Published_At DESC);

-- =============================================================================
-- PORTFOLIO X-RAY
-- =============================================================================

CREATE TABLE IF NOT EXISTS Fund_Composition (
    Securities_Id                  INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Asset_Cash_Pct                 NUMERIC(6,4),
    Asset_Stock_Pct                NUMERIC(6,4),
    Asset_Bond_Pct                 NUMERIC(6,4),
    Asset_Preferred_Pct            NUMERIC(6,4),
    Asset_Convertible_Pct          NUMERIC(6,4),
    Asset_Other_Pct                NUMERIC(6,4),
    Sector_Weightings              JSONB,
    Category_Name                  VARCHAR(100),
    Fund_Family                    VARCHAR(150),
    Legal_Type                     VARCHAR(50),
    Expense_Ratio_Pct              NUMERIC(6,4),
    Category_Avg_Expense_Ratio_Pct NUMERIC(6,4),
    Total_Net_Assets               NUMERIC(20,2),
    Holdings_Turnover_Pct          NUMERIC(6,4),
    Bond_Ratings                   JSONB,
    Bond_Duration                  NUMERIC(8,4),
    Bond_Maturity                  NUMERIC(8,4),
    Equity_PE                      NUMERIC(10,4),
    Equity_PB                      NUMERIC(10,4),
    Equity_PS                      NUMERIC(10,4),
    Equity_PCF                     NUMERIC(10,4),
    Equity_Median_Market_Cap       NUMERIC(20,2),
    Equity_3yr_Earnings_Growth_Pct NUMERIC(8,4),
    Last_Updated                   TIMESTAMPTZ DEFAULT NOW(),
    Fetch_Error                    TEXT,
    Category_Override              VARCHAR(50),
    Morningstar_Style_Box          VARCHAR(50),
    Morningstar_Category           VARCHAR(100),
    Morningstar_Category_Override  VARCHAR(100),
    Morningstar_Broad_Category     VARCHAR(100),
    Morningstar_Portfolio_Date     DATE,
    Morningstar_Id                 VARCHAR(20),
    Morningstar_Updated            TIMESTAMPTZ,
    Asset_Class_Override           VARCHAR(20),
    Expense_Ratio_Override         NUMERIC(6,4),
    Manual_Overrides               JSONB
);
-- A fund's own breakdown by country (Reports -> Inv. Portfolio -> Country Exposure): the share of the fund,
-- per kind of holding and country: downloaded from the fund's provider (see Fund_Country_Sources and the
-- fund_countries scheduler job) or entered by hand; Origin says which.
CREATE TABLE IF NOT EXISTS Fund_Country_Exposure (
    Securities_Id INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Kind          VARCHAR(20) NOT NULL CHECK (Kind IN ('Stocks', 'Government Bonds', 'Corporate Bonds', 'Other')),
    Country       VARCHAR(2) NOT NULL,
    Weight_Pct    NUMERIC(8, 4) NOT NULL CHECK (Weight_Pct >= 0),
    Source        VARCHAR(100),
    As_Of         DATE,
    Updated_At    TIMESTAMPTZ DEFAULT NOW(),
    Origin        VARCHAR(20) NOT NULL DEFAULT 'manual',   -- 'manual' or the provider the downloader used
    PRIMARY KEY (Securities_Id, Kind, Country)
);

-- A fund's own breakdown by currency (Reports -> Inv. Portfolio -> Currency Exposure).
CREATE TABLE IF NOT EXISTS Fund_Currency_Exposure (
    Securities_Id INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Currency      VARCHAR(3) NOT NULL,
    Weight_Pct    NUMERIC(8, 4) NOT NULL CHECK (Weight_Pct >= 0),
    Source        VARCHAR(100),
    As_Of         DATE,
    Updated_At    TIMESTAMPTZ DEFAULT NOW(),
    Origin        VARCHAR(20) NOT NULL DEFAULT 'manual',
    PRIMARY KEY (Securities_Id, Currency)
);

-- Market Watch (Market Data -> Market Watch): a daily log of the indicators' readings, and the status changes.
CREATE TABLE IF NOT EXISTS Market_Watch_Log (
    Log_Date   DATE PRIMARY KEY,
    Overall    VARCHAR(10),
    Fcf        VARCHAR(10),
    Spreads    VARCHAR(10),
    Ten_Year   VARCHAR(10),
    Breadth    VARCHAR(10),
    Readings   JSONB,
    Created_At TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS Market_Watch_Backtests (
    Run_Id          SERIAL PRIMARY KEY,
    Run_At          TIMESTAMPTZ DEFAULT NOW(),
    Trigger         VARCHAR(30),
    Rule_Version    VARCHAR(16),
    Summary         JSONB,
    Result          JSONB,
    Material_Change TEXT,
    Scope           VARCHAR(20) NOT NULL DEFAULT 'market'     -- 'market' (Market Watch) or 'local:<country>' (Local Market Watch)
);
CREATE TABLE IF NOT EXISTS Local_Watch_Log (
    Log_Date   DATE NOT NULL,
    Country    VARCHAR(2) NOT NULL,
    Overall    VARCHAR(10),
    Trend      VARCHAR(10),
    Breadth    VARCHAR(10),
    Banks      VARCHAR(10),
    Sovereign  VARCHAR(10),
    Readings   JSONB,
    Created_At TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (Log_Date, Country)
);
CREATE TABLE IF NOT EXISTS Market_Watch_Events (
    Event_Id    SERIAL PRIMARY KEY,
    Event_At    TIMESTAMPTZ DEFAULT NOW(),
    Indicator   VARCHAR(20) NOT NULL,
    From_Status VARCHAR(10),
    To_Status   VARCHAR(10),
    Message     TEXT
);

-- Which provider page refreshes a fund's country rows (none = justETF by ISIN).
CREATE TABLE IF NOT EXISTS Fund_Country_Sources (
    Securities_Id INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Provider      VARCHAR(20) NOT NULL CHECK (Provider IN ('ishares', 'vanguard', 'justetf', 'file', 'invesco', 'vaneck')),
    Url           TEXT,
    Kind          VARCHAR(20) CHECK (Kind IN ('Stocks', 'Government Bonds', 'Corporate Bonds', 'Other')),
    Updated_At    TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS Fund_Top_Holdings (
    Fund_Holding_Id  SERIAL PRIMARY KEY,
    Securities_Id    INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Rank             SMALLINT NOT NULL,
    Symbol           VARCHAR(20) NOT NULL,
    Holding_Name     VARCHAR(200),
    Weight_Pct       NUMERIC(6,4) NOT NULL,
    Source           VARCHAR(10) NOT NULL DEFAULT 'yahoo',
    UNIQUE(Securities_Id, Rank)
);
CREATE INDEX IF NOT EXISTS idx_fund_top_holdings_symbol ON Fund_Top_Holdings(Symbol);

-- =============================================================================
-- SECURITY DETAIL QUOTE
-- =============================================================================

-- Daily quote fields (day/52-week range, volume, P/E, market cap) for Security
-- Detail's Overview tab, from yfinance's ticker.info. Kept in its own 1:1
-- child table rather than bloating Securities.
-- Price feeds that keep failing (3+ in a row: retried every 6 hours; listed in Market Data → Price Feeds)
CREATE TABLE IF NOT EXISTS Price_Feed_Status (
    Securities_Id    INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Source           VARCHAR(20) NOT NULL,          -- 'yahoo' | 'tradingview'
    Fail_Count       INTEGER NOT NULL DEFAULT 0,    -- consecutive failed price fetches
    First_Failed_At  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    Last_Failed_At   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    Last_Error       TEXT,
    PRIMARY KEY (Securities_Id, Source)
);

-- The broker's own closing price of each held security (IB Flex mark price), compared with Oikos's in Market Data → Price Feeds.
CREATE TABLE IF NOT EXISTS Broker_Prices (
    Securities_Id  INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Source         VARCHAR(20) NOT NULL,          -- 'ib'
    Price_Date     DATE NOT NULL,
    Price          NUMERIC(20,8) NOT NULL,
    Currency       VARCHAR(10),
    Exchange       VARCHAR(30),
    Symbol         VARCHAR(40),
    Saved_At       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (Securities_Id, Source, Price_Date)
);

CREATE TABLE IF NOT EXISTS Securities_Quote (
    Securities_Id     INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Prev_Close        NUMERIC(20,8),
    Day_Open          NUMERIC(20,8),
    Day_High          NUMERIC(20,8),
    Day_Low           NUMERIC(20,8),
    Week52_High       NUMERIC(20,8),
    Week52_Low        NUMERIC(20,8),
    Volume            BIGINT,
    Avg_Volume        BIGINT,
    Trailing_PE       NUMERIC(10,4),
    Market_Cap        NUMERIC(20,2),
    Quote_Updated_At  TIMESTAMPTZ,
    -- Fair Value estimate: this security's own historical median P/E (from
    -- Securities_Annual_EPS below) times its current normalized EPS — an
    -- approximation of the "reversion to historical trading multiple" idea behind
    -- services like GuruFocus's GF Value, not a reproduction of any such service's
    -- actual, undisclosed formula. Blank for bonds/ETFs/crypto or loss-making
    -- companies where the inputs don't apply.
    Fair_Value        NUMERIC,
    Fair_Value_Pe     NUMERIC,
    Fair_Value_Eps    NUMERIC,
    Fair_Value_Years  INTEGER
);

-- Raw historical Diluted EPS per fiscal year (from Yahoo's income_stmt — free tier
-- only exposes ~4 years), feeding the Fair_Value* columns above.
CREATE TABLE IF NOT EXISTS Securities_Annual_EPS (
    Securities_Id    INTEGER NOT NULL
                     REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Fiscal_Year_End  DATE NOT NULL,
    Diluted_EPS      NUMERIC,
    PRIMARY KEY (Securities_Id, Fiscal_Year_End)
);

-- Raw balance-sheet/income-statement/cash-flow line items per fiscal year (from
-- Yahoo's balance_sheet/income_stmt/cashflow — free tier exposes ~4 years, stock
-- tickers only; ETFs/funds/bonds have no financial statements). Feeds the
-- Piotroski F-Score and Altman Z-Score computed live in
-- database/queries.py::get_fundamental_scores — stored as raw inputs rather than
-- pre-computed scores so the scoring logic can be revised without a re-download,
-- and so the per-criterion breakdown (which of the 9 F-Score tests passed) can be
-- shown without recomputing from statements each time.
CREATE TABLE IF NOT EXISTS Securities_Fundamentals (
    Securities_Id       INTEGER NOT NULL
                        REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Fiscal_Year_End     DATE NOT NULL,
    Total_Assets        NUMERIC,
    Total_Liabilities   NUMERIC,
    Current_Assets      NUMERIC,
    Current_Liabilities NUMERIC,
    Long_Term_Debt      NUMERIC,
    Retained_Earnings   NUMERIC,
    Shares_Outstanding  NUMERIC,
    Total_Revenue       NUMERIC,
    Gross_Profit        NUMERIC,
    Ebit                NUMERIC,
    Net_Income          NUMERIC,
    Operating_Cash_Flow NUMERIC,
    PRIMARY KEY (Securities_Id, Fiscal_Year_End)
);

-- One row per security actually queried for fundamentals — tracks fetch health
-- independently of Securities_Fundamentals itself, since a security with zero
-- statement years (Yahoo has none for it, e.g. many ETFs/foreign small-caps) would
-- otherwise leave no row anywhere to distinguish "not yet checked" from "checked,
-- Yahoo has nothing." Mirrors Fund_Composition's Fetch_Error convention.
CREATE TABLE IF NOT EXISTS Securities_Fundamentals_Status (
    Securities_Id INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Last_Updated  TIMESTAMPTZ,
    Fetch_Error   TEXT
);

CREATE TABLE IF NOT EXISTS Alerts (
    Alert_Id      SERIAL PRIMARY KEY,
    Alert_Type    TEXT NOT NULL,
    Securities_Id INTEGER REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Asset_Type    TEXT,
    Threshold     NUMERIC(20,8),
    Direction     TEXT,
    Is_Active     BOOLEAN DEFAULT TRUE,
    Note          TEXT,
    Created_At    TIMESTAMP DEFAULT NOW(),
    Currencies_Id       INTEGER REFERENCES Currencies(Currencies_Id) ON DELETE CASCADE,   -- currency alerts (fx_above / fx_below): the currency ...
    Currencies_Id_Quote INTEGER REFERENCES Currencies(Currencies_Id) ON DELETE CASCADE    -- ... and the one its rate is quoted in (NULL = the storage base, EUR)
);

CREATE TABLE IF NOT EXISTS Signal_Notifications (
    Securities_Id     INTEGER PRIMARY KEY
                      REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Last_Known_Signal TEXT,
    Previous_Signal   TEXT,
    Changed_At        TIMESTAMP DEFAULT NOW(),
    Acknowledged      BOOLEAN DEFAULT TRUE
);

-- Mirrors Signal_Notifications above but tracks the Altman Z-Score risk zone
-- (Safe/Grey/Distress) instead of the buy/sell signal — see
-- database/queries.py::refresh_fundamentals_notifications.
CREATE TABLE IF NOT EXISTS Fundamentals_Notifications (
    Securities_Id   INTEGER PRIMARY KEY
                    REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Last_Known_Zone TEXT,
    Previous_Zone   TEXT,
    Changed_At      TIMESTAMP DEFAULT NOW(),
    Acknowledged    BOOLEAN DEFAULT TRUE
);
-- The Z-Score itself next to the zone, so a zone change can show "2.85 -> 1.72".
ALTER TABLE Fundamentals_Notifications ADD COLUMN IF NOT EXISTS Last_Known_Score NUMERIC;
ALTER TABLE Fundamentals_Notifications ADD COLUMN IF NOT EXISTS Previous_Score   NUMERIC;

-- Dismiss button backing for live-computed Dashboard alerts (golden/death cross,
-- trailing stop) that have no acknowledgment table of their own — see
-- _ensure_live_alert_dismissals_table's docstring in database/queries.py for how a
-- dismissal self-heals (deleted the moment its own condition is no longer true).
CREATE TABLE IF NOT EXISTS Live_Alert_Dismissals (
    Securities_Id INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Alert_Type    TEXT NOT NULL,
    Dismissed_At  TIMESTAMP DEFAULT NOW(),
    PRIMARY KEY (Securities_Id, Alert_Type)
);

-- Dismissed Dashboard alerts that are identified by a key rather than by their own table
-- (support / resistance, price alerts, upcoming events, split mismatches, allocation drift) —
-- see database/alert_groups.py. A row is dropped once its alert is no longer active.
CREATE TABLE IF NOT EXISTS Alert_Dismissals (
    Alert_Key    TEXT PRIMARY KEY,
    Alert_Type   TEXT NOT NULL,
    Dismissed_At TIMESTAMP DEFAULT NOW()
);

-- Dashboard alerts already sent to Telegram, so each is sent once — database/alert_groups.py::send_new_alert_telegrams.
CREATE TABLE IF NOT EXISTS Alert_Telegram_Sent (
    Alert_Key TEXT PRIMARY KEY,
    Sent_At   TIMESTAMP DEFAULT NOW()
);

-- What the connected banks and brokers last sent, and what is left to import, update or reconcile, for the Dashboard's Imports
-- alerts — see data/import_checks.py. One row per linked bank account ("eb:<account>") or broker.
CREATE TABLE IF NOT EXISTS Import_Checks (
    Target        TEXT PRIMARY KEY,
    Importer      TEXT NOT NULL,
    Accounts_Id   INTEGER REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Checked_At    TIMESTAMPTZ,
    Status        TEXT,                          -- ok, empty, error, expired
    Message       TEXT,
    Fail_Count    INTEGER NOT NULL DEFAULT 0,
    Failing_Since TIMESTAMPTZ,
    Raw           JSONB,                         -- the rows sent, kept when a later answer is empty
    Raw_At        TIMESTAMPTZ,
    Signature     TEXT,                          -- of the accounts' transactions the items were compared with
    Items         JSONB,                         -- [{id, kind, date, acc}]
    Alert_State   JSONB                          -- {account: {batch, seen}}: a dismissed alert returns only with a new item
);

-- The checks behind the fixers in Tools → Database, run in the background: how many rows each found, for the Dashboard's alerts, and
-- the investment transactions the user chose to ignore in Investment Data Quality — see database/data_checks.py.
CREATE TABLE IF NOT EXISTS Data_Checks (
    Check_Id    TEXT PRIMARY KEY,
    Checked_At  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    Found       INTEGER NOT NULL DEFAULT 0,
    Alert_State JSONB                            -- {batch, seen}: a dismissed alert returns only with a new row
);

CREATE TABLE IF NOT EXISTS Data_Check_Ignored (
    Check_Id   TEXT NOT NULL,
    Row_Id     TEXT NOT NULL,                    -- an Investments_Id
    Ignored_At TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (Check_Id, Row_Id)
);

-- A security's Action verdict (Portfolio Action Signals): the smoothed score, its level (0 Sell/Avoid … 4 Add/Buy),
-- the reasons, and the last move between the three outer groups (Reduce / Sell, Hold, Add) for the Action Change alert —
-- see database/action_signal.py.
CREATE TABLE IF NOT EXISTS Action_Signals (
    Securities_Id    INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Level            SMALLINT NOT NULL,
    Score            NUMERIC(6,1),
    Why              TEXT,
    Bucket           TEXT,
    Previous_Bucket  TEXT,
    Changed_At       TIMESTAMP DEFAULT NOW(),
    Acknowledged     BOOLEAN DEFAULT TRUE,
    Updated_At       TIMESTAMP DEFAULT NOW()
);

-- The daily log of every security's Action — what the score is later back-tested against (data/action_backtest.py).
CREATE TABLE IF NOT EXISTS Action_History (
    Securities_Id  INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
    Log_Date       DATE NOT NULL,
    Level          SMALLINT NOT NULL,
    Score          NUMERIC(6,1),
    Raw_Score      NUMERIC(6,1),
    Held           BOOLEAN,
    Why            TEXT,
    PRIMARY KEY (Securities_Id, Log_Date)
);

-- The Plan page: dated to-do steps (a rebalancing plan, a tax-year checklist) with a morning Telegram reminder —
-- Status is open / done / skipped; see database/plan.py.
CREATE TABLE IF NOT EXISTS Plan_Items (
    Plan_Items_Id SERIAL PRIMARY KEY,
    Plan_Name     TEXT NOT NULL DEFAULT 'My plan',
    Due_Date      DATE NOT NULL,
    Title         TEXT NOT NULL,
    Details       TEXT,
    Status        TEXT NOT NULL DEFAULT 'open',
    Done_At       TIMESTAMP,
    Sort_Order    INTEGER NOT NULL DEFAULT 0,
    Created_At    TIMESTAMP DEFAULT NOW()
);
ALTER TABLE Plan_Items ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_plan_items_due ON Plan_Items (Due_Date) WHERE Status = 'open';

-- Private funds (Reports -> Private Funds): a commitment and its dated calls, distributions and NAVs — see database/private_funds.py.
CREATE TABLE IF NOT EXISTS Private_Funds (
    Private_Funds_Id SERIAL PRIMARY KEY,
    Name          TEXT NOT NULL,
    Manager       TEXT,
    Fund_Type     TEXT NOT NULL DEFAULT 'Private Equity',
    Vintage_Year  INTEGER,
    Currency      VARCHAR(3) NOT NULL DEFAULT 'EUR',
    Commitment    NUMERIC(18,2) NOT NULL DEFAULT 0,
    Accounts_Id   INTEGER REFERENCES Accounts(Accounts_Id) ON DELETE SET NULL,
    Status        TEXT NOT NULL DEFAULT 'active',
    Notes         TEXT,
    Created_At    TIMESTAMP DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS Private_Fund_Events (
    Private_Fund_Events_Id SERIAL PRIMARY KEY,
    Private_Funds_Id INTEGER NOT NULL REFERENCES Private_Funds(Private_Funds_Id) ON DELETE CASCADE,
    Event_Date    DATE NOT NULL,
    Event_Type    TEXT NOT NULL,
    Amount        NUMERIC(18,2) NOT NULL,
    Note          TEXT,
    Created_At    TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_private_fund_events_fund ON Private_Fund_Events (Private_Funds_Id, Event_Date);

-- The Retirement Planner (Reports -> Financial Planning): saved plans / scenarios. Params is the whole plan as JSON (database/retirement.py);
-- one plan is the base the others are compared with.
CREATE TABLE IF NOT EXISTS Retirement_Plans (
    Retirement_Plans_Id SERIAL PRIMARY KEY,
    Name        TEXT NOT NULL,
    Params      JSONB NOT NULL,
    Is_Base     BOOLEAN NOT NULL DEFAULT FALSE,
    Created_At  TIMESTAMP DEFAULT NOW(),
    Updated_At  TIMESTAMP DEFAULT NOW()
);
ALTER TABLE Retirement_Plans ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE;


-- =============================================================================
-- SCHEDULER
-- =============================================================================

CREATE TABLE IF NOT EXISTS Scheduler_Jobs (
    job_id       VARCHAR(80)  PRIMARY KEY,
    name         VARCHAR(200) NOT NULL,
    description  TEXT,
    schedule     VARCHAR(200),
    enabled      BOOLEAN NOT NULL DEFAULT TRUE,
    last_run     TIMESTAMPTZ,
    last_status  VARCHAR(20),
    last_message TEXT,
    Fail_Count    INTEGER NOT NULL DEFAULT 0,   -- failed runs in a row
    Failing_Since TIMESTAMPTZ                   -- the first of them
);


-- =============================================================================
-- MATERIALIZED VIEWS  (refresh: SELECT refresh_mv_prices_fx();)
-- =============================================================================

-- Fast latest-price lookup (replaces expensive DISTINCT ON correlated subqueries)
CREATE MATERIALIZED VIEW IF NOT EXISTS mv_latest_prices AS
    SELECT DISTINCT ON (Securities_Id)
        Securities_Id,
        Date  AS price_date,
        Close AS latest_close
    FROM Historical_Prices
    ORDER BY Securities_Id, Date DESC
WITH DATA;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mv_latest_prices ON mv_latest_prices(Securities_Id);

-- Fast latest-FX lookup
CREATE MATERIALIZED VIEW IF NOT EXISTS mv_latest_fx AS
    SELECT DISTINCT ON (Currencies_Id_1)
        Currencies_Id_1,
        Date    AS fx_date,
        FX_Rate AS latest_rate
    FROM Historical_FX
    ORDER BY Currencies_Id_1, Date DESC
WITH DATA;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mv_latest_fx ON mv_latest_fx(Currencies_Id_1);

-- Refresh both views in one call
CREATE OR REPLACE FUNCTION refresh_mv_prices_fx()
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
    REFRESH MATERIALIZED VIEW CONCURRENTLY mv_latest_prices;
    REFRESH MATERIALIZED VIEW CONCURRENTLY mv_latest_fx;
END;
$$;


-- =============================================================================
-- COLLATION REFRESH  (run after PostgreSQL upgrades)
-- =============================================================================
-- ALTER DATABASE "Finance" REFRESH COLLATION VERSION;


-- =============================================================================
-- VIEWS
-- =============================================================================

-- v_transactions_eur: all transactions with amounts converted to EUR via the
-- latest available FX rate. Used by the AI assistant so it can aggregate
-- spending/income in EUR without writing multi-currency FX joins.
-- Exclude internal transfers by filtering WHERE accounts_id_target IS NULL.
CREATE OR REPLACE VIEW v_transactions_eur AS
SELECT
    t.transactions_id,
    t.date,
    t.description,
    t.total_amount,
    c.currencies_shortname                                             AS currency,
    COALESCE(
        (SELECT fx.fx_rate FROM historical_fx fx
         WHERE fx.currencies_id_1 = a.currencies_id
         ORDER BY fx.date DESC LIMIT 1), 1
    )                                                                  AS fx_rate,
    t.total_amount * COALESCE(
        (SELECT fx.fx_rate FROM historical_fx fx
         WHERE fx.currencies_id_1 = a.currencies_id
         ORDER BY fx.date DESC LIMIT 1), 1
    )                                                                  AS amount_eur,
    t.payees_id,
    p.payees_name                                                      AS payee,
    a.accounts_id,
    a.accounts_name,
    a.accounts_type,
    t.accounts_id_target
FROM transactions t
JOIN accounts a    ON a.accounts_id    = t.accounts_id
JOIN currencies c  ON c.currencies_id  = a.currencies_id
LEFT JOIN payees p ON p.payees_id      = t.payees_id;


-- =============================================================================
-- LABELS  (database/labels.py)
-- =============================================================================

-- A label's id is kept in Labels_Ids on Transactions, Splits, Recurring_Templates and Recurring_Template_Splits (above).
CREATE TABLE IF NOT EXISTS Labels (
    Labels_Id   SERIAL PRIMARY KEY,
    Labels_Name VARCHAR(80) NOT NULL,
    Notes       TEXT,
    Is_Active   BOOLEAN NOT NULL DEFAULT TRUE,
    Created_At  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_labels_name ON Labels (LOWER(Labels_Name));
CREATE INDEX IF NOT EXISTS idx_transactions_labels ON Transactions (Transactions_Id) WHERE Labels_Ids IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_splits_labels ON Splits (Transactions_Id) WHERE Labels_Ids IS NOT NULL;

-- =============================================================================
-- HOME INVENTORY AND ATTACHED FILES  (database/inventory.py, database/attachments.py)
-- =============================================================================

-- Transactions_Id has no foreign key in either table: undoing the delete of a transaction brings its receipts and links back.
CREATE TABLE IF NOT EXISTS Inventory_Items (
    Inventory_Items_Id SERIAL PRIMARY KEY,
    Name              VARCHAR(200) NOT NULL,
    Item_Type         VARCHAR(80),
    Location          VARCHAR(80),          -- the property; the room in it is Room
    Room              VARCHAR(80),
    Purchase_Date     DATE,
    Price             NUMERIC(14,2),
    Currency          VARCHAR(3) NOT NULL DEFAULT 'EUR',
    Replacement_Value NUMERIC(14,2),
    Warranty_Until    DATE,
    Serial_Number     VARCHAR(120),
    Status            VARCHAR(20) NOT NULL DEFAULT 'owned',
    Notes             TEXT,
    Transactions_Id   INTEGER,
    Created_At        TIMESTAMPTZ NOT NULL DEFAULT now(),
    Shop_Link         TEXT,                 -- a shop that sells it, for the cost to replace
    Price_Checked_On  DATE,
    Price_Problem     TEXT
);

-- Shop prices found for an item: 'new' until reviewed, then 'used' as its Replacement_Value or 'kept' (the old value stays)
CREATE TABLE IF NOT EXISTS Inventory_Prices (
    Inventory_Prices_Id SERIAL PRIMARY KEY,
    Inventory_Items_Id  INTEGER NOT NULL REFERENCES Inventory_Items(Inventory_Items_Id) ON DELETE CASCADE,
    Found_On    DATE NOT NULL DEFAULT CURRENT_DATE,
    Price       NUMERIC(14,2) NOT NULL,
    Currency    VARCHAR(3) NOT NULL,
    Old_Value   NUMERIC(14,2),
    Status      VARCHAR(10) NOT NULL DEFAULT 'new'
);
CREATE INDEX IF NOT EXISTS idx_inventory_prices ON Inventory_Prices (Inventory_Items_Id, Inventory_Prices_Id);

CREATE TABLE IF NOT EXISTS Attachments (
    Attachments_Id     SERIAL PRIMARY KEY,
    Transactions_Id    INTEGER,
    Inventory_Items_Id INTEGER REFERENCES Inventory_Items(Inventory_Items_Id) ON DELETE CASCADE,
    File_Name          VARCHAR(200) NOT NULL,
    Mime               VARCHAR(40) NOT NULL,
    Size_Bytes         INTEGER NOT NULL,
    Sha256             CHAR(64) NOT NULL,
    Data               BYTEA NOT NULL,
    Created_At         TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(Transactions_Id, Inventory_Items_Id) = 1)
);
CREATE INDEX IF NOT EXISTS idx_attachments_tx ON Attachments (Transactions_Id) WHERE Transactions_Id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_attachments_item ON Attachments (Inventory_Items_Id) WHERE Inventory_Items_Id IS NOT NULL;

-- =============================================================================
-- ASSET VALUES  (database/asset_values.py: Reports -> Asset Values)
-- =============================================================================

-- How each Real Estate / Vehicle / Asset account is valued; the value itself is the account's balance
CREATE TABLE IF NOT EXISTS Asset_Valuations (
    Accounts_Id   INTEGER PRIMARY KEY REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Remind_Months INTEGER,                  -- NULL = as in App Settings, 0 = no reminder
    Yearly_Pct    NUMERIC(6,2),             -- lost a year; NULL = worked out from the account (vehicles)
    Discount_Pct  NUMERIC(5,2),             -- taken off asking prices
    Link          TEXT,
    Notes         TEXT,
    Market_Value  NUMERIC(14,2),            -- an estimate shown next to the value, not in net worth
    Market_Date   DATE,
    Index_Country VARCHAR(2),
    Loss_Category_Id INTEGER REFERENCES Categories(Categories_Id) ON DELETE SET NULL  -- given to the entry of a lower value; NULL = none
);

CREATE TABLE IF NOT EXISTS Asset_Value_Checks (
    Asset_Value_Checks_Id SERIAL PRIMARY KEY,
    Accounts_Id     INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
    Checked_On      DATE NOT NULL,
    Old_Value       NUMERIC(14,2) NOT NULL,
    New_Value       NUMERIC(14,2) NOT NULL,
    Prices          JSONB,
    Discount_Pct    NUMERIC(5,2),
    Transactions_Id INTEGER,                -- the entry it made, if the value changed; undone or deleted = the check no longer counts
    Created_At      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_asset_value_checks ON Asset_Value_Checks (Accounts_Id, Checked_On);

CREATE TABLE IF NOT EXISTS House_Price_Index (
    Country VARCHAR(2) NOT NULL,
    Quarter DATE NOT NULL,                  -- its first day
    Value   NUMERIC(12,4) NOT NULL,
    PRIMARY KEY (Country, Quarter)
);

-- =============================================================================
-- CHANGE HISTORY  (database/change_log.py: undo, History, recovery from a backup)
-- =============================================================================

-- Every change to a transaction, split or investment, with the row before and after it. Kept for the days set in Tools → System → App Settings.
CREATE TABLE IF NOT EXISTS Change_Log (
    Change_Id    BIGSERIAL PRIMARY KEY,
    Changed_At   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    Action_Id    TEXT NOT NULL,
    Users_Id     INTEGER,
    Username     TEXT,
    Source       TEXT,
    Table_Name   TEXT NOT NULL,
    Op           CHAR(1) NOT NULL,
    Row_Id       INTEGER NOT NULL,
    Accounts_Id  INTEGER,
    Derived      BOOLEAN NOT NULL DEFAULT FALSE,
    Old_Row      JSONB,
    New_Row      JSONB
);
CREATE INDEX IF NOT EXISTS idx_change_log_action ON Change_Log (Action_Id, Change_Id);
CREATE INDEX IF NOT EXISTS idx_change_log_time ON Change_Log (Changed_At);
CREATE TABLE IF NOT EXISTS Change_Undos (
    Action_Id  TEXT PRIMARY KEY,
    Undone_By  TEXT NOT NULL,
    Undone_At  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION record_change() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
    o record; n record; oj jsonb; nj jsonb; j jsonb;
BEGIN
    IF TG_OP <> 'INSERT' THEN o := OLD; o.embedding := NULL; oj := to_jsonb(o) - 'embedding'; END IF;
    IF TG_OP <> 'DELETE' THEN n := NEW; n.embedding := NULL; nj := to_jsonb(n) - 'embedding'; END IF;
    IF oj IS NOT DISTINCT FROM nj THEN RETURN NULL; END IF;
    j := COALESCE(nj, oj);
    INSERT INTO public.Change_Log (Action_Id, Users_Id, Username, Source, Table_Name, Op, Row_Id, Accounts_Id, Derived, Old_Row, New_Row)
    VALUES (COALESCE(NULLIF(current_setting('oikos.action', true), ''), 'tx-' || pg_current_xact_id()::text),
            NULLIF(current_setting('oikos.user_id', true), '')::int,
            NULLIF(current_setting('oikos.username', true), ''),
            COALESCE(NULLIF(current_setting('oikos.source', true), ''), NULLIF(current_setting('application_name', true), ''), 'database'),
            TG_TABLE_NAME, left(TG_OP, 1), (j ->> TG_ARGV[0])::int, (j ->> 'accounts_id')::int,
            COALESCE(current_setting('oikos.derived', true), '') = '1', oj, nj);
    RETURN NULL;
END $fn$;

CREATE OR REPLACE TRIGGER trg_record_change AFTER INSERT OR UPDATE OR DELETE ON public.transactions
    FOR EACH ROW EXECUTE FUNCTION record_change('transactions_id');
CREATE OR REPLACE TRIGGER trg_record_change AFTER INSERT OR UPDATE OR DELETE ON public.splits
    FOR EACH ROW EXECUTE FUNCTION record_change('splits_id');
CREATE OR REPLACE TRIGGER trg_record_change AFTER INSERT OR UPDATE OR DELETE ON public.investments
    FOR EACH ROW EXECUTE FUNCTION record_change('investments_id');


-- =============================================================================
-- HISTORICAL_PRICES PARTITIONING  (migration guide — apply when table is large)
-- =============================================================================
--
-- 1. Rename original:
--    ALTER TABLE Historical_Prices RENAME TO Historical_Prices_old;
--
-- 2. Create partitioned table:
--    CREATE TABLE Historical_Prices (
--        Securities_Id INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
--        Date DATE NOT NULL,
--        Close NUMERIC(20, 8) NOT NULL,
--        High NUMERIC(20, 8), Low NUMERIC(20, 8), Volume BIGINT,
--        embedding vector(768),
--        PRIMARY KEY (Securities_Id, Date)
--    ) PARTITION BY RANGE (Date);
--
-- 3. Create year partitions:
--    CREATE TABLE Historical_Prices_2020 PARTITION OF Historical_Prices
--        FOR VALUES FROM ('2020-01-01') TO ('2021-01-01');
--    -- repeat for each year…
--
-- 4. Copy data and drop old table:
--    INSERT INTO Historical_Prices SELECT * FROM Historical_Prices_old;
--    DROP TABLE Historical_Prices_old;
