// Read settings from the .env file in the project folder, if there is one.
// Variables already set (by the shell, Docker or the hosting service) always win over the file.
// Imported first by each program (server, admin, migrate); tests set their own values instead.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const file = resolve(process.env.ENV_FILE ?? resolve(__dirname, '..', '.env'));
if (existsSync(file)) process.loadEnvFile(file);
else if (process.env.ENV_FILE) throw new Error(`ENV_FILE points to ${file}, which does not exist.`);
