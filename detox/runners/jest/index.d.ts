import type { EnvironmentContext, JestEnvironmentConfig } from '@jest/environment';
import type { Circus } from '@jest/types';
import { TestEnvironment } from 'jest-environment-node';

/** The Detox jest environment; extend it for a project's own environment. */
export declare class DetoxCircusEnvironment extends TestEnvironment {
  constructor(config: JestEnvironmentConfig, context: EnvironmentContext);
  setup(): Promise<void>;
  teardown(): Promise<void>;
  handleTestEvent(event: Circus.Event, state: Circus.State): void | Promise<void>;
}

/** jest `globalSetup`: prepares the Detox run for this jest invocation. */
export declare function globalSetup(globalConfig?: unknown, projectConfig?: unknown): Promise<void>;

/** jest `globalTeardown`: ends the Detox run for this jest invocation. */
export declare function globalTeardown(): Promise<void>;

export default DetoxCircusEnvironment;
