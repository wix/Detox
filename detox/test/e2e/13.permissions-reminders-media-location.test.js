const { RESULTS } = require('react-native-permissions');

const BASIC_PERMISSIONS_TO_CHECK = [
  'reminders',
  'medialibrary'
];

const LOCATION_ALWAYS = 'location_always';
const LOCATION_WHEN_IN_USE = 'location_when_in_use';

describe(':ios: Permissions', () => {
  BASIC_PERMISSIONS_TO_CHECK.forEach((name) => {
    describe(name, () => {
      const authorizationStatus = element(by.id(name));

      it('should find element with test-id: ' + name, async () => {
        await device.launchApp({delete: true});
        await element(by.text('Permissions')).tap();

        await expect(authorizationStatus).toBeVisible();
      });

      it('should show default permissions when undefined', async () => {
        await device.launchApp({delete: true});
        await element(by.text('Permissions')).tap();

        await expect(authorizationStatus).toHaveText(RESULTS.DENIED);
      });

      it('should show default permissions when defined to `unset`', async () => {
        const permissions = {[name]: 'unset'};

        await device.launchApp({permissions, delete: true});
        await element(by.text('Permissions')).tap();

        await expect(authorizationStatus).toHaveText(RESULTS.DENIED);
      });

      it('should grant permission', async () => {
        const permissions = {[name]: 'YES'};

        await device.launchApp({permissions, delete: true});
        await element(by.text('Permissions')).tap();

        await expect(authorizationStatus).toHaveText('granted');
      });

      it('should block permissions', async () => {
        const permissions = {[name]: 'NO'};

        await device.launchApp({permissions, delete: true});
        await element(by.text('Permissions')).tap();

        await expect(authorizationStatus).toHaveText(RESULTS.BLOCKED);
      });
    });
  });

  describe("location", () => {
    const locationAlways = element(by.id(LOCATION_ALWAYS));
    const locationInuse = element(by.id(LOCATION_WHEN_IN_USE));

    it('should find status elements', async () => {
      await device.launchApp({delete: true});
      await element(by.text('Permissions')).tap();

      await expect(locationAlways).toBeVisible();
      await expect(locationInuse).toBeVisible();
    });

    it('should show default permissions when undefined', async () => {
      await device.launchApp({delete: true});
      await element(by.text('Permissions')).tap();

      await expect(locationAlways).toHaveText(RESULTS.DENIED);
      await expect(locationInuse).toHaveText(RESULTS.DENIED);
    });

    it('should show default permissions when defined to `unset`', async () => {
      const permissions = {location: 'unset'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(locationAlways).toHaveText(RESULTS.DENIED);
      await expect(locationInuse).toHaveText(RESULTS.DENIED);
    });

    it('should grant permission `inuse`', async () => {
      const permissions = {location: 'inuse'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(locationAlways).toHaveText(RESULTS.BLOCKED);
      await expect(locationInuse).toHaveText(RESULTS.GRANTED);
    });

    it('should grant permission `always`', async () => {
      const permissions = {location: 'always'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(locationAlways).toHaveText(RESULTS.GRANTED);
      await expect(locationInuse).toHaveText(RESULTS.GRANTED);
    });

    it('should block permissions', async () => {
      const permissions = {location: 'never'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(locationAlways).toHaveText(RESULTS.BLOCKED);
      await expect(locationInuse).toHaveText(RESULTS.BLOCKED);
    });
  });
});
