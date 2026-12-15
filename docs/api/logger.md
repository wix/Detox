# Logger

`session.log` writes lines to the run's log on the Detox server. `session.step` groups the lines and Detox calls of a test into named steps.
Read the log with `npx detox logs <runId>`.

```js
const { session } = require('detox');
```

## `session.log([fields,] message)`

Writes an `info` line. Use `session.log.error`, `session.log.warn`, `session.log.info` or `session.log.debug` for another level:

```js
session.log('opening the settings screen');
session.log.warn('the feature flag is off');
session.log.info({ userId: 42 }, 'signed in');
```

`fields` is an object that the line carries as is.

## `session.step(name, fn)`

Runs `fn` inside a step named `name` and ends the step when `fn` finishes. The step ends as `passed` when `fn` returns and `failed` when it throws.
Detox calls and log lines inside `fn` are recorded under the step. Steps nest.

```js
await session.step('log in', async () => {
  await element(by.id('email')).typeText('user@example.com');
  await element(by.id('submit')).tap();
});
```

## `session.step(name)`

Begins a step and returns its handle. End it yourself:

```js
const seeding = session.step('seed data');
// …
seeding.end({ status: 'passed' });
```

`status` is one of `passed`, `failed`, `skipped` or `aborted`.
