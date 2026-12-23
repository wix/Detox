const { RESULTS } = require('react-native-permissions');
const { isIOS18OrHigher } = require('./utils/deviceInfo');

const BASIC_PERMISSIONS_TO_CHECK = [
  'calendar'
];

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

  describe("faceid", () => {
    const faceid = element(by.id('faceid'));

    it('should find status elements', async () => {
      await device.launchApp({ delete: true });
      await element(by.text('Permissions')).tap();

      await expect(faceid).toBeVisible();
    });

    it('should get unavailable status when biometrics are not enrolled', async () => {
      await device.setBiometricEnrollment(false);

      await device.launchApp({ delete: true });
      await element(by.text('Permissions')).tap();

      await expect(faceid).toHaveText(RESULTS.UNAVAILABLE);
    });

    describe("when biometrics are enrolled", () => {
      beforeEach(async () => {
        await device.setBiometricEnrollment(true);
      });

      it('should show default permissions when undefined', async () => {
        await device.launchApp({ delete: true });
        await element(by.text('Permissions')).tap();

        await expect(faceid).toHaveText(RESULTS.DENIED);
      });

      it('should show default permissions when defined to `unset`', async () => {
        const permissions = { faceid: 'unset' };

        await device.launchApp({ permissions, delete: true });
        await element(by.text('Permissions')).tap();

        await expect(faceid).toHaveText(RESULTS.DENIED);
      });

      // todo: Skipped due to an error coming from react-native-permissions. Fix or implement a custom check.
      it.skip('should grant permission', async () => {
        const permissions = { faceid: 'YES' };

        await device.launchApp({ permissions, delete: true });
        await element(by.text('Permissions')).tap();

        await expect(faceid).toHaveText('granted');
      });

      it('should block permissions', async () => {
        const permissions = { faceid: 'NO' };

        await device.launchApp({ permissions, delete: true });
        await element(by.text('Permissions')).tap();

        // iOS 18+ changed behavior: FaceID permissions set to NO now return DENIED instead of BLOCKED
        await expect(faceid).toHaveText(isIOS18OrHigher() ? RESULTS.DENIED : RESULTS.BLOCKED);
      });
    });
  });
});
