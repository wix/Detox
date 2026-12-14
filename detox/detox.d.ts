// `import type { Direction } from 'detox/detox'`: the Detox 20 module path,
// typed from the Detox 21 client.
import type { AppElement } from './dist/client';

export type Direction = NonNullable<Parameters<AppElement['scroll']>[1]>;
