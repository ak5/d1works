export async function shippingQueue(store: D1Database) {
  const { results } = await store.prepare(`
    SELECT order_no FROM orders
    WHERE status = 'paid'
    ORDER BY paid_at, order_no
    LIMIT 20
  `).all<{ order_no: number }>()
  return results.map(row => row.order_no)
}

export function claimOrder(store: D1Database, orderNo: number, employeeId: string) {
  return store.prepare(`
    UPDATE orders SET status = 'packing', claimed_by = ?
    WHERE order_no = ? AND status = 'paid'
    RETURNING order_no, claimed_by
  `).bind(employeeId, orderNo).first<{ order_no: number, claimed_by: string }>()
}
