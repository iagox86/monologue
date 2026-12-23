import { freeform } from './freeform.ts';
import { french } from './french.ts';
import { frenchimprov } from './frenchimprov.ts';
import { frenchquiz } from './frenchquiz.ts';
import { improv } from './improv.ts';
import { memdeck } from './memdeck.ts';
import type { ClientModule } from './types.ts';

// Adding a module = write it, then list it here (and on the server).
export const modules: ClientModule[] = [freeform, improv, memdeck, french, frenchimprov, frenchquiz];
export const getModule = (id: string) => modules.find((m) => m.id === id);
