import './env'; // before anything reads process.env
import { Logger } from '@nestjs/common';
import { createApp } from './app';
import { loadConfig } from './config';

async function main() {
  const config = loadConfig();
  const app = await createApp(config);
  await app.listen(config.port, '0.0.0.0');
  new Logger('Salon').log(`API ready on port ${config.port}`);
}

main().catch((error) => {
  console.error(error.message ?? error);
  process.exit(1);
});
