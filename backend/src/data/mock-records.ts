import type { Payment } from '../types/domain';

const names = ['Aarav Sharma','Diya Patel','Arjun Mehta','Ananya Singh','Kabir Kumar','Isha Verma','Rohan Gupta','Meera Joshi','Vihaan Shah','Sara Khan','Aditya Rao','Nisha Iyer','Rahul Das','Priya Nair','Dev Malhotra','Kavya Reddy','Neel Kapoor','Tara Bose','Aryan Jain','Maya Pillai'];
const statuses: Payment['status'][] = ['succeeded', 'pending', 'failed', 'refunded'];

export const mockPayments: readonly Payment[] = Object.freeze(names.map((customerName, index) => ({
  id: `pay_${String(index + 1).padStart(4, '0')}`,
  customerName,
  email: `${customerName.toLowerCase().replace(/\s+/g, '.')}@example.com`,
  amount: (499 + index * 137.25).toFixed(2),
  currency: 'INR',
  status: statuses[index % statuses.length]!,
  updatedAt: new Date(Date.UTC(2026, 6, 1, 8, index * 17)).toISOString(),
  cursor: index + 1,
})));
