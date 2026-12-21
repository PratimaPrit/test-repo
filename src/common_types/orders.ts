// Stored as JSON in orders.items; shared by the storage model and the domain model.
export interface OrderItem {
  name?: string;
  quantity: number;
  price: number;
}
