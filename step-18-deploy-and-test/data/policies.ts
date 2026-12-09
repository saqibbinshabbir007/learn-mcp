// Sales policies for two kinds of Stockroom customer, as numbered rules.
// `npm run embed` splits each document into one passage per rule, embeds it
// and loads it for a company. The two sets differ on purpose: the enterprise
// distributor allows a lower discount without approval (5% against 10%), so
// the same question gets each company's own rule.

export interface PolicyDocument {
  slug: string;
  title: string;
  text: string;
}

export const POLICY_SETS: Record<"standard" | "enterprise", PolicyDocument[]> = {
  standard: [
    {
      slug: "discounts",
      title: "Discount policy",
      text: `1. Sales staff may give up to 10% off the list price on any order without asking for approval.
2. A discount above 10% and up to 15% needs approval from a company admin before the order is created.
3. No order may get more than 15% off in total, whoever approves it.
4. Orders of 50 or more units of one product get an automatic 3% volume discount, which counts toward the 10% limit.
5. Cooking oil and sugar are never discounted while their prices are under government review.
6. Every discount is recorded on the order with its reason, such as volume or a festival offer.`,
    },
    {
      slug: "returns",
      title: "Returns policy",
      text: `1. Customers may return unopened goods within 14 days of the order date for full credit.
2. Damaged goods are accepted only if the damage happened in transit and is reported within 48 hours of delivery.
3. Rice, flour and sugar cannot be returned once the bag has been opened.
4. A return must quote the original order number, for example SO-0042.
5. Returns are refunded as credit against the next order, never as cash.
6. Stock that is already expired when it is delivered is replaced free of charge.`,
    },
    {
      slug: "credit-terms",
      title: "Credit terms",
      text: `1. A new customer pays cash on delivery for their first three orders.
2. After three orders paid on time, a customer may buy on 30 days credit up to PKR 500,000.
3. A credit limit above PKR 500,000 needs approval from a company admin.
4. An invoice unpaid after 30 days gets a reminder, and after 45 days the customer's new orders are put on hold.
5. A late payment fee of 2% a month is charged on invoices unpaid after 45 days.
6. Every customer's credit limit is reviewed every six months.`,
    },
  ],
  enterprise: [
    {
      slug: "discounts",
      title: "Discount policy",
      text: `1. Sales staff may give up to 5% off the list price without approval.
2. A discount above 5% and up to 8% needs approval from the regional sales manager.
3. Discounts above 8% are not allowed on any order.
4. Orders of 100 or more units of one product get a 2% volume discount on that product.
5. Discounts cannot be combined with a customer's festival offer.
6. Staff must write the reason for every discount on the order.`,
    },
    {
      slug: "returns",
      title: "Returns policy",
      text: `1. Unopened stock may be returned within 7 days of delivery.
2. Goods damaged in transit must be photographed and reported on the day of delivery.
3. Opened food items cannot be returned.
4. Every return needs a return number from the warehouse before goods are sent back.
5. Accepted returns are refunded by bank transfer within 10 working days.
6. A 5% restocking fee applies to returns of more than 50 units.`,
    },
    {
      slug: "credit-terms",
      title: "Credit terms",
      text: `1. Every new customer needs a signed credit application before their first order.
2. Approved customers get 60 days credit up to PKR 2,000,000.
3. Credit limits above PKR 2,000,000 are decided by the finance director.
4. Invoices overdue by more than 60 days stop all new deliveries until they are paid.
5. Late payments are charged 1.5% a month from the due date.
6. Credit limits are reviewed every year in July, at the start of the fiscal year.`,
    },
  ],
};

export type PolicySet = keyof typeof POLICY_SETS;
