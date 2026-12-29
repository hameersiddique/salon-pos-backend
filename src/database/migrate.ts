import '../env'; // before anything reads process.env
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { loadConfig } from '../config';
import { dataSourceOptions, prepareDatabase } from './data-source';

async function main() {
  const config = loadConfig();
  const db = await new DataSource(dataSourceOptions(config.databaseUrl, config.databaseSsl)).initialize();
  await prepareDatabase(db);
  await db.destroy();
  console.log('Database is up to date.');
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
