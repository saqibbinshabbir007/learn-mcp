# Client validation: Stockroom Inventory

This file records Stockroom Inventory tried with a real small business (or a classmate playing one): what they told me, what I proposed, the price, how the demo went, and five acceptance tests in their words.

**Status:** the proposal, price and acceptance tests are written. The interview and the live demo are still to do, after the server is deployed. Sections marked "to fill in" stay empty until they happen, so that nothing here is invented.

## 1. Discovery (30-minute interview)

**Client:** to fill in (business name, city, what they sell, number of staff in the stockroom)
**Who I spoke to:** to fill in (name and role: owner, manager or storekeeper)
**Date and how:** to fill in

### Questions I ask

1. How do you know today what is on the shelf? Who counts, how often, and where is it written down?
2. Walk me through the last time you ran out of something. How did you find out, and what did it cost you?
3. How is an order to a supplier made today? Who decides, who sends it, and how?
4. Who is allowed to approve spending, and up to what amount?
5. How do you know a delivery has arrived, and that it was complete? What happens when it is late or short?
6. Which ten to twenty items matter most? Which suppliers do you use for them?
7. Do your staff use Claude, ChatGPT or WhatsApp at work? On a phone or a computer?
8. What would make you stop using a new system after a week?
9. What do you pay today for the time this takes (a clerk, your own evenings)?
10. If this worked, what would you expect to pay a month?

### What they said

To fill in after the interview: their answers in their own words, the pains they named, and anything that surprised me.

## 2. Proposal (one page)

**For:** a small distributor or retailer with one stockroom, a manager or owner who approves spending, and one to five staff.

**The problem:** stock is counted in a notebook or a spreadsheet, orders go out on WhatsApp, and nobody notices a late delivery until a customer's order cannot be packed.

**What I deliver:**

- Stockroom Inventory connected to the client's Claude or ChatGPT accounts, for the manager and each staff member, with their own company's data only.
- Their catalog, suppliers, supplier prices and opening stock loaded, with a reorder point and order quantity for each product.
- Staff record what they take, damage, return or count by saying it; stock on hand is always the sum of what happened.
- A reorder form that suggests what to order from whom, at the supplier's price.
- Purchase orders that a manager approves or rejects, and that are then chased automatically if the delivery is late (reminders every 2 days by default, three times, then marked overdue).
- A dashboard: stock value, low and out-of-stock items, open and overdue orders, and spending this month against last.
- One training session (one hour) for the manager and staff.

**Out of scope:**

- Sending orders to suppliers by email or WhatsApp (the manager sends the approved order; the app records it as sent).
- Sales, invoices, accounting and payments to suppliers.
- More than one stock location, barcode scanning, and unit conversions.
- A custom mobile app; the client uses Claude or ChatGPT.

**Timeline:** setup and training in one week from receiving the product list; then a one-month pilot.

**Pilot success test:** at the end of the month, no stock-out of any of the client's top twenty items, and every delivery late by more than the reminder gap was flagged in the app.

## 3. Price

| Item | Price | What it covers |
| --- | --- | --- |
| Setup (once) | PKR 25,000 | Loading the catalog, suppliers, prices and opening stock; reorder rules; one hour of training |
| Team plan (monthly) | $19 a month (about PKR 5,300), paid by card through Stripe, or invoiced in PKR | Up to 10,000 calls a month for the whole company, all features, support by message |
| Managed reorder service (optional, monthly) | PKR 25,000 a month | I check stock weekly, prepare the purchase orders for the owner to approve, and chase late deliveries; includes the Team plan |

**The costs behind the price:** Cloudflare Workers Paid ($5 a month) and Neon (free at pilot size, about $20 a month once paid) are shared by every company. One busy company costs well under a dollar a month to run. The rest of the price pays for setup, support and, for the managed service, my weekly time. `NOTES.md` has the full reasoning.

## 4. Demo and feedback

**Date, who attended, which client (Claude or ChatGPT):** to fill in

I follow the three-minute demo script in `NOTES.md`, then let the client drive with their own questions.

**What they liked:** to fill in
**What confused them:** to fill in
**What they asked for that is not built:** to fill in
**What I changed after the demo:** to fill in

## 5. Acceptance tests (in the client's words)

Each test is written the way the client would say it. I mark it passed or failed after the client tries it themselves in their own account.

| # | The client says | How I check it passed | Result |
| --- | --- | --- | --- |
| 1 | "When I ask what is running low, I see every item at or below its minimum, with how many we have and how many are already ordered." | The stock table, Low tab, matches a shelf count of five low items | not yet tried |
| 2 | "When my storekeeper takes boxes off the shelf and tells the app, the stock goes down straight away, and it never goes below zero." | Issue 6 boxes; stock drops by 6; an issue larger than stock on hand is refused with the number on hand | not yet tried |
| 3 | "My staff can raise an order, but only I can approve it, and nothing is sent without my approval." | Staff create an order; staff approval is refused; manager approval shows "sent" on the card | not yet tried |
| 4 | "If a supplier is late, the app tells me, without me having to remember." | Set reminders to 1 day; after a day with no delivery the card shows "reminder 1 of 3"; after three, overdue on the dashboard | not yet tried |
| 5 | "No other business using this app can see my stock, my suppliers or my prices." | Signed in as a second test company: the stock table, suppliers and a guessed order number show none of the client's data | not yet tried |

**Passed:** 0 of 5 so far (none tried yet).
