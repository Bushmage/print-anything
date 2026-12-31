import { writeFileSync } from 'node:fs';
import { askDriver } from '../src/core/drivers/run.js';
import { gutenprintFiles } from '../src/core/drivers/data.js';
writeFileSync(process.argv[2], await askDriver('gutenprint', { args: ['list'], ...gutenprintFiles() }));
