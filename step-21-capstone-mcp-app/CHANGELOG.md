# Changelog

Stockroom Inventory, Stockroom's second product. Versions follow semantic versioning (see `RELEASE.md`).

## 1.0.0 (step 21)

First release of Stockroom Inventory. It starts from the sales server's platform (sign-in, tenancy, security, tests, environments and billing), with none of its sales features.

- **Added:**
  - a new Neon schema: suppliers, products, supplier prices, purchase orders and their lines, and an append-only stock ledger with a `stock_on_hand` view, all under forced row-level security;
  - stock tools: `list_stock`, `get_product`, `record_stock_movement`, `get_inventory_kpis`;
  - catalog and supplier tools: `list_suppliers`, `get_supplier`, and for managers `add_product`, `set_reorder_rule`, `add_supplier`, `set_supplier_price`;
  - purchasing tools: `open_reorder_form`, `create_purchase_order`, `list_purchase_orders`, `get_purchase_order`, `receive_purchase_order`, and for managers `approve_purchase_order` and `cancel_purchase_order` (confirmed by typing CANCEL);
  - the purchase-order Workflow: waits up to seven days for a manager, re-checks authority and plan, records the order as sent, then waits for the delivery with up to three reminders before marking it overdue;
  - a purchase-order draft built over several messages, in the user's Durable Object;
  - four widgets: stock table, reorder form, purchase-order card and KPI dashboard;
  - company settings for currency and reminder days;
  - a 25-prompt eval set from a stockroom worker and a manager.
- **Changed:** every metered call costs one unit; roles read as manager (company admin) and staff (member).
- **Removed (sales server only):** orders and customers, search by meaning, skills, imports, reports, Tasks, Events, the enterprise tier and the directory listing pack.
- **Users must:** connect to the new URL. It is a new server with its own sign-in database.
