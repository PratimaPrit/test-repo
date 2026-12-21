// Stored as JSON in orders.items; shared by the storage model and the domain model.
// Kept exactly as the customer sent it: no field is filled in.
export interface OrderItem {
  name?: string;
  quantity?: number;
  price?: number;
}
