export const SECURITY_TYPES = ['Stock', 'ETF', 'Bond', 'Mutual Fund', 'Crypto', 'Option', 'Commodity', 'PF_Unit', 'CD', 'Emp. Stock Opt.', 'FX Spot', 'Market Index', 'CFD', 'Closed-End Fund', 'Other']

// 'At Maturity' only makes sense for a coupon (a lump-sum bond payout) — dividends never work that way.
export const COUPON_FREQUENCIES = ['Annual', 'Semi-Annual', 'Quarterly', 'Monthly', 'At Maturity']

export const DIVIDEND_FREQUENCIES = ['Annual', 'Semi-Annual', 'Quarterly', 'Monthly']

export const EMPTY_SECURITY_FORM: Record<string, string> = {
  ticker: '', name: '', type: 'Stock', currencies_id: '', is_active: 'true', is_tax_exempt: 'false',
  isin: '', sector: '', industry: '', yahoo_ticker: '', tv_symbol: '', tv_exchange: '',
  maturity_date: '', coupon_rate: '', coupon_frequency: '', face_value: '',
  dividend_yield: '', dividend_rate: '', dividend_frequency: '', ex_dividend_date: '',
  dividend_pay_date: '', payout_ratio: '', five_year_avg_yield: '',
  analyst_rating: '', analyst_target_price: '',
  tax_category: '', issuer_id: '', country: '', dividend_paid_as: '',
}
