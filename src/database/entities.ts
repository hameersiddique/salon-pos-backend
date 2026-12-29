// Table mappings. The schema itself (constraints, triggers) is defined in the migrations.
import { Column, CreateDateColumn, Entity, PrimaryColumn, PrimaryGeneratedColumn, type ValueTransformer } from 'typeorm';

/** bigint columns arrive as strings; amounts are well within safe integer range. */
const num: ValueTransformer = { to: (v) => v, from: (v) => (v === null || v === undefined ? null : Number(v)) };
const money = () => Column({ type: 'bigint', transformer: num });
const moneyOrNull = () => Column({ type: 'bigint', transformer: num, nullable: true });
const text = () => Column({ type: 'text' });
const textOrNull = () => Column({ type: 'text', nullable: true });
const int = () => Column({ type: 'int' });
const intOrNull = () => Column({ type: 'int', nullable: true });
const bool = () => Column({ type: 'boolean' });
const uuid = () => Column({ type: 'uuid' });
const uuidOrNull = () => Column({ type: 'uuid', nullable: true });
const time = () => Column({ type: 'timestamptz' });
const timeOrNull = () => Column({ type: 'timestamptz', nullable: true });
const day = () => Column({ type: 'date' });
const dayOrNull = () => Column({ type: 'date', nullable: true });
const created = () => CreateDateColumn({ type: 'timestamptz' });
const json = () => Column({ type: 'jsonb', nullable: true });

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() email: string;
  @text() passwordHash: string;
  @bool() isSuperAdmin: boolean;
  @uuidOrNull() staffId: string | null;
  @int() failedAttempts: number;
  @timeOrNull() lockedUntil: Date | null;
  @created() createdAt: Date;
}

@Entity('sessions')
export class Session {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() userId: string;
  @uuid() family: string;
  @text() tokenHash: string;
  @time() expiresAt: Date;
  @timeOrNull() revokedAt: Date | null;
  @textOrNull() revokedReason: string | null;
  @text() ip: string;
  @text() userAgent: string;
  @created() createdAt: Date;
}

@Entity('staff')
export class StaffRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() phone: string;
  @text() email: string;
  @text() address: string;
  @text() photo: string;
  @text() cnic: string;
  @text() designation: string;
  @day() joiningDate: string;
  @moneyOrNull() salary: number | null;
  @text() status: 'active' | 'inactive' | 'suspended' | 'terminated';
  @json() schedule: { day: number; start: string; end: string }[] | null;
  @bool() portalEnabled: boolean;
  @created() createdAt: Date;
}

@Entity('staff_documents')
export class StaffDocument {
  @PrimaryColumn({ type: 'uuid' }) staffId: string;
  @PrimaryColumn({ type: 'text' }) kind: 'cnic_front' | 'cnic_back';
  @text() data: string;
  @uuidOrNull() uploadedBy: string | null;
  @text() uploadedByName: string;
  @created() createdAt: Date;
}

@Entity('roles')
export class RoleRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() description: string;
  @created() createdAt: Date;
}

@Entity('permissions')
export class PermissionRow {
  @PrimaryColumn({ type: 'text' }) key: string;
  @text() module: string;
  @text() label: string;
}

@Entity('role_permissions')
export class RolePermission {
  @PrimaryColumn({ type: 'uuid' }) roleId: string;
  @PrimaryColumn({ type: 'text' }) permissionKey: string;
}

@Entity('staff_roles')
export class StaffRole {
  @PrimaryColumn({ type: 'uuid' }) staffId: string;
  @PrimaryColumn({ type: 'uuid' }) roleId: string;
}

@Entity('user_permissions')
export class UserPermission {
  @PrimaryColumn({ type: 'uuid' }) staffId: string;
  @PrimaryColumn({ type: 'text' }) permissionKey: string;
  @text() effect: 'allow' | 'deny';
}

@Entity('customers')
export class CustomerRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() phone: string;
  @text() status: 'active' | 'inactive' | 'blocked';
  @text() notes: string;
  @int() totalVisits: number;
  @money() totalSpent: number;
  @int() loyaltyStamps: number;
  @timeOrNull() lastVisitAt: Date | null;
  @created() createdAt: Date;
}

@Entity('services')
export class ServiceRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() description: string;
  @money() price: number;
  @intOrNull() durationMin: number | null;
  @bool() active: boolean;
  @timeOrNull() deletedAt: Date | null;
  @created() createdAt: Date;
  @time() updatedAt: Date;
}

@Entity('deals')
export class DealRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() description: string;
  @text() discountType: 'none' | 'fixed' | 'percent' | 'price';
  @money() discountValue: number;
  @moneyOrNull() promoPrice: number | null;
  @dayOrNull() promoStart: string | null;
  @dayOrNull() promoEnd: string | null;
  @dayOrNull() startDate: string | null;
  @dayOrNull() endDate: string | null;
  @intOrNull() maxTotalUses: number | null;
  @intOrNull() maxUsesPerCustomer: number | null;
  @bool() active: boolean;
  @timeOrNull() deletedAt: Date | null;
  @created() createdAt: Date;
  @time() updatedAt: Date;
}

@Entity('deal_services')
export class DealService {
  @PrimaryColumn({ type: 'uuid' }) dealId: string;
  @PrimaryColumn({ type: 'uuid' }) serviceId: string;
  @int() quantity: number;
  @int() position: number;
}

@Entity('discount_rules')
export class DiscountRuleRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() type: 'fixed' | 'percent';
  @money() value: number;
  @text() condition: 'every' | 'first_visit' | 'min_visits' | 'every_nth_visit' | 'min_spend' | 'selected_customers';
  @money() threshold: number;
  @money() minAmount: number;
  @moneyOrNull() maxDiscount: number | null;
  @dayOrNull() startDate: string | null;
  @dayOrNull() endDate: string | null;
  @int() priority: number;
  @bool() active: boolean;
  @timeOrNull() deletedAt: Date | null;
  @created() createdAt: Date;
  @time() updatedAt: Date;
}

@Entity('customer_discount_rules')
export class CustomerDiscountRule {
  @PrimaryColumn({ type: 'uuid' }) ruleId: string;
  @PrimaryColumn({ type: 'uuid' }) customerId: string;
}

@Entity('transactions')
export class TransactionRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() number: string;
  @text() idempotencyKey: string;
  @text() requestHash: string;
  @time() createdAt: Date;
  @uuid() customerId: string;
  @text() customerName: string;
  @text() customerPhone: string;
  @uuid() staffUserId: string;
  @text() staffName: string;
  @uuidOrNull() servedByStaffId: string | null;
  @text() servedByName: string;
  @money() subtotal: number;
  @money() dealDiscount: number;
  @money() customerDiscount: number;
  @money() manualDiscount: number;
  @uuidOrNull() customerRuleId: string | null;
  @textOrNull() customerRuleName: string | null;
  @text() discountOrder: 'after_deal' | 'before_deal';
  @money() tax: number;
  @int() taxRate: number;
  @bool() taxInclusive: boolean;
  @money() total: number;
  @text() status: 'completed' | 'partially_refunded' | 'refunded' | 'cancelled';
  @money() refunded: number;
  @text() manualReason: string;
  @text() cancelReason: string;
  @uuid() branchId: string;
}

@Entity('transaction_items')
export class TransactionItem {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() transactionId: string;
  @int() position: number;
  @text() type: 'service' | 'deal';
  @uuid() refId: string;
  @text() name: string;
  @int() quantity: number;
  @money() unitPrice: number;
  @money() original: number;
  @money() dealDiscount: number;
  @money() net: number;
  @json() components: { serviceId: string; name: string; quantity: number; unitPrice: number }[];
}

@Entity('transaction_discounts')
export class TransactionDiscount {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() transactionId: string;
  @text() kind: 'deal' | 'customer' | 'manual';
  @money() amount: number;
  @uuidOrNull() ruleId: string | null;
  @textOrNull() ruleName: string | null;
  @json() details: unknown;
  @uuid() appliedBy: string;
  @text() appliedByName: string;
  @textOrNull() reason: string | null;
  @created() createdAt: Date;
}

@Entity('payments')
export class Payment {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() transactionId: string;
  @text() method: string;
  @money() amount: number;
  @money() amountReceived: number;
  @money() change: number;
  @text() reference: string;
  @text() status: 'paid' | 'refunded' | 'partially_refunded' | 'voided';
  @time() paidAt: Date;
}

@Entity('refunds')
export class RefundRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() transactionId: string;
  @money() amount: number;
  @text() reason: string;
  @uuid() byUserId: string;
  @text() byName: string;
  @created() createdAt: Date;
}

@Entity('receipts')
export class ReceiptRow {
  @PrimaryColumn({ type: 'uuid' }) transactionId: string;
  @text() receiptNo: string;
  @int() printCount: number;
  @created() createdAt: Date;
}

@Entity('receipt_prints')
export class ReceiptPrint {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() transactionId: string;
  @uuid() userId: string;
  @text() userName: string;
  @created() printedAt: Date;
}

@Entity('attendance')
export class AttendanceRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() staffId: string;
  @day() date: string;
  @time() checkIn: Date;
  @timeOrNull() checkOut: Date | null;
  @text() source: 'biometric' | 'manual' | 'self';
  @textOrNull() outSource: 'biometric' | 'manual' | 'self' | null;
  @text() remarks: string;
  @text() reason: string;
  @uuidOrNull() createdBy: string | null;
  @text() createdByName: string;
  @uuidOrNull() branchId: string | null;
  @created() createdAt: Date;
}

@Entity('biometric_devices')
export class DeviceRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() type: 'generic' | 'zkteco' | 'simulator';
  @text() serialNumber: string;
  @text() apiKeyHash: string;
  @bool() active: boolean;
  @timeOrNull() lastSeenAt: Date | null;
  @bool() offlineNotified: boolean;
  @uuid() branchId: string;
  @created() createdAt: Date;
}

@Entity('biometric_identifiers')
export class BiometricIdentifier {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() deviceId: string;
  @text() deviceUserId: string;
  @uuid() staffId: string;
}

@Entity('biometric_events')
export class BiometricEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() deviceId: string;
  @text() deviceUserId: string;
  @time() occurredAt: Date;
  @text() outcome: string;
  @created() receivedAt: Date;
}

@Entity('device_commands')
export class DeviceCommand {
  @PrimaryGeneratedColumn('increment') id: number;
  @uuid() deviceId: string;
  @text() command: string;
  @timeOrNull() sentAt: Date | null;
  @textOrNull() result: string | null;
  @created() createdAt: Date;
}

@Entity('expenses')
export class ExpenseRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @day() date: string;
  @text() category: string;
  @text() description: string;
  @money() amount: number;
  @bool() voided: boolean;
  @bool() paidFromDrawer: boolean;
  @uuid() branchId: string;
  @uuid() createdBy: string;
  @text() createdByName: string;
  @created() createdAt: Date;
}

@Entity('products')
export class ProductRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() name: string;
  @text() category: string;
  @text() unit: string;
  @int() lowStockAt: number;
  @bool() active: boolean;
  @created() createdAt: Date;
}

@Entity('stock_movements')
export class StockMovement {
  @PrimaryGeneratedColumn('uuid') id: string;
  @uuid() productId: string;
  @text() type: 'purchase' | 'usage' | 'adjust';
  @int() quantity: number;
  @text() note: string;
  @text() userName: string;
  @uuid() branchId: string;
  @created() createdAt: Date;
}

@Entity('notifications')
export class NotificationRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @text() type: string;
  @text() title: string;
  @text() body: string;
  @textOrNull() permission: string | null;
  @uuidOrNull() branchId: string | null;
  @created() createdAt: Date;
}

@Entity('notification_reads')
export class NotificationRead {
  @PrimaryColumn({ type: 'uuid' }) userId: string;
  @time() readAt: Date;
}

@Entity('audit_logs')
export class AuditRow {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' }) id: string;
  @uuidOrNull() userId: string | null;
  @text() userName: string;
  @text() module: string;
  @text() action: string;
  @text() recordId: string;
  @json() before: unknown;
  @json() after: unknown;
  @text() ip: string;
  @created() createdAt: Date;
}

@Entity('system_settings')
export class SettingsRow {
  @PrimaryColumn({ type: 'int' }) id: number;
  @Column({ type: 'jsonb' }) data: Record<string, unknown>;
}

export const ENTITIES = [
  User, Session, StaffRow, StaffDocument, RoleRow, PermissionRow, RolePermission, StaffRole, UserPermission, CustomerRow, ServiceRow,
  DealRow, DealService, DiscountRuleRow, CustomerDiscountRule, TransactionRow, TransactionItem, TransactionDiscount,
  Payment, RefundRow, ReceiptRow, ReceiptPrint, AttendanceRow, DeviceRow, BiometricIdentifier, BiometricEvent,
  DeviceCommand, ExpenseRow, ProductRow, StockMovement, NotificationRow, NotificationRead, AuditRow, SettingsRow,
];
