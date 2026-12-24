// The shop's own data. In your app this is your database.
const customers = {
  ravi: {
    name: "Ravi",
    repairs: [{ id: "PS-1042", bike: "Trek city bike", work: "New brake pads, gears adjusted", status: "Ready for pickup", price: "₹1,450" }],
  },
  maya: {
    name: "Maya",
    repairs: [{ id: "PS-1057", bike: "Hero electric bike", work: "Battery replacement", status: "Waiting for the battery", price: "₹8,900" }],
  },
};
let nextId = 1060;

export const customer = (id) => (Object.hasOwn(customers, id) ? customers[id] : undefined);

export function bookRepair(id, { bike, problem, day }) {
  const text = (value, field) => {
    const s = typeof value === "string" ? value.trim().slice(0, 120) : "";
    if (!s) throw new Error(`${field} is missing: ask the customer`);
    return s;
  };
  const { repairs } = customers[id];
  const repair = { bike: text(bike, "bike"), work: text(problem, "problem"), status: `Booked for ${text(day, "day")}` };
  // Models repeat tool calls, often in other words: one booking for each bike and day, a repeat updates it.
  const key = (r) => `${r.bike}|${r.status}`.toLowerCase();
  const same = repairs.find((r) => key(r) === key(repair));
  if (same) return Object.assign(same, { work: repair.work });
  const created = { id: `PS-${nextId++}`, ...repair, price: "Quote after inspection" };
  repairs.push(created);
  return created;
}
