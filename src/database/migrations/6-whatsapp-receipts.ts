import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Receipts are sent to customers on WhatsApp as a picture. Each send is kept, like a print. */
export class WhatsappReceipts1700000000006 implements MigrationInterface {
  name = 'WhatsappReceipts1700000000006';

  async up(q: QueryRunner): Promise<void> {
    await q.query("ALTER TABLE receipt_prints ADD COLUMN channel text NOT NULL DEFAULT 'print' CHECK (channel IN ('print','whatsapp'))");
    await q.query('ALTER TABLE receipts ADD COLUMN sent_count int NOT NULL DEFAULT 0');
  }

  async down(): Promise<void> {
    throw new Error('Restore from a backup instead.');
  }
}
