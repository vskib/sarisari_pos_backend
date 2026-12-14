# TindaFlow backend

## Local setup

1. Install Node.js 20 or newer.
2. Create a file named `.env` with `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STORE_NAME`, and `CORS_ORIGINS=http://localhost:5173`. Every setting is listed in `src/config.js`.
3. Run `npm ci`, then `npm start`.

The service role key has full database access. Keep it on the backend host, out of source control, browser variables, and support messages. Production frontend origins must use HTTPS and be listed exactly in `CORS_ORIGINS`.

## Database setup

The API expects its Supabase schema, row policies, and database functions to be installed before use. This checkout includes incremental business-expense, product-image, category, product sale-mode, bundle-checkout, and Utang/Lista migrations, but not the complete core schema, so a new database cannot be initialized from this repository alone. For a new store, use `../supabase/new-store/README.md`, which sets up everything at once. For a store that is already running, apply the migrations in order to the existing core schema. Migration `008_add_utang_customers.sql` adds customer credit accounts, partial-payment ledger entries, payment methods, and custom-price checkout lines. Migration `010_archive_paid_utang_customers.sql` adds safe removal of fully paid customers while preserving their sales history. Migration `011_add_jsonb_object_length_helper.sql` fixes Utang checkout validation on PostgreSQL. Migration `012_record_sale_item_costs.sql` saves each item’s cost when it is sold so later cost changes do not alter past profit; apply it before deploying a backend that reads `sale_item_costs`. Migration `013_voids_offline_expiry_pins.sql` adds voided sales, sales made without internet, product expiry dates, and staff PINs; apply it before deploying a backend that has `src/pins.js`. An older backend keeps working after it is applied. Migration `014_cash_movements_and_utang_payments.sql` adds cash taken from or added to the drawer, and one Utang payment that covers the oldest sales first; apply it before deploying a backend that has `src/cashDays.js`. Migration `015_erase_paid_customer_details.sql` erases a customer’s name, address, and limit 2 months after their Utang is fully paid, every day at 3:00 AM with `pg_cron`; apply it before putting the Privacy page online, because that page promises it. No backend change is needed. Migration `016_cashier_shifts.sql` keeps when each cashier last started selling and was last active; apply it before deploying a backend that has `src/routes/shifts.js`. Migration `017_security_events.sql` keeps wrong PIN tries and after-hours openings for 30 days for the owner’s bell; apply it before deploying a backend that has `src/securityEvents.js`. Migration `018_custom_item_quantity.sql` lets a custom item have a quantity; apply it before deploying a backend that accepts `custom_qty`. An older backend keeps working after it is applied. Migration `019_rename_product_category.sql` lets the owner rename a category and all its products in one step; apply it before deploying a backend that can rename categories. Migration `020_utang_balances_delivery_costs.sql` adds old Utang balances, unpaid days, Utang payments made without internet, how an expense was paid, and what a delivery cost; apply it before deploying a backend that has `src/shoppingList.js`. An older backend keeps working after it is applied. Migration `021_security_hardening.sql` makes PIN locks longer after repeated wrong tries, tells the owner about sales made without internet that are below the list price or over the Utang limit, and limits who can list product photos; apply it before deploying a backend that has `src/photos.js`. An older backend keeps working after it is applied.

## Emails to the owner

When a cashier starts selling, the backend emails every active owner at the address they sign in with, once a day for each cashier. Set these in the backend environment; without them everything works, but no email is sent.

| Setting | Meaning |
|---|---|
| `SMTP_HOST` | Server of the email service, such as `smtp-relay.brevo.com`. The same service as the Supabase custom SMTP sender can be used. |
| `SMTP_PORT` | `587` if left out. Render’s free plan blocks 25, 465 and 587, so use `2525` there if the email service offers it. |
| `SMTP_USER`, `SMTP_PASS` | The SMTP login and key of the email service. |
| `MAIL_FROM` | Sender address, already verified with the email service. |

A failed email is logged as `[shift] email failed` and never stops the cashier from selling.

## Utang limit for customers added by cashiers

`CASHIER_UTANG_LIMIT` is the limit, in pesos, of every customer a cashier adds. The default is `500`; `0` means no Utang until the owner sets a limit. Whatever limit a cashier's device sends is ignored. Owners choose any limit, and only they can change it later.

## Cashier hours

`CASHIER_HOURS` is when cashier accounts work, in hours of the Philippine day. The default `5-24` is 5:00 AM to midnight; `0-24` turns this off. Cashiers get 15 more minutes to finish the last customer. After that the owner can open a cashier's account for one hour by typing the owner PIN on the cashier's device. Sales made without internet are still accepted at any time. The owner's own account always works.
